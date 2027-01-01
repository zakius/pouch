// Deploy as a web app running as its owner. Keep the project private.
// Set KINDLE_ADDRESS and a separate POUCH_<profile> key in Script Properties.
const MAX_BYTES = 25000000;
const WINDOW_MS = 120000;

function mac_(fields, secret) {
  const bytes = Utilities.computeHmacSha256Signature(
    JSON.stringify(fields), secret, Utilities.Charset.UTF_8
  );
  return Utilities.base64Encode(bytes);
}

function matches_(tag, expected) {
  if (typeof tag !== "string" || tag.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= tag.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

function output_(data) {
  return ContentService.createTextOutput(JSON.stringify(data)).setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  try {
    const body = e.postData.contents;
    if (body.length > Math.ceil(MAX_BYTES / 3) * 4 + 4096) return output_(null);
    const fields = JSON.parse(body);
    if (!Array.isArray(fields)) return output_(null);
    const tag = fields.pop();
    const [version, action, property, nonce, time] = fields;
    if (
      version !== "pouch-1" || !["check", "send", "disconnect"].includes(action) ||
      fields.length !== (action === "send" ? 9 : 5) ||
      typeof property !== "string" || !/^POUCH_[A-Za-z0-9_-]{1,32}$/.test(property) ||
      typeof nonce !== "string" || !/^[a-f0-9-]{36}$/.test(nonce) ||
      !Number.isSafeInteger(time) || Math.abs(Date.now() - time) > WINDOW_MS
    ) return output_(null);

    const properties = PropertiesService.getScriptProperties();
    const secret = properties.getProperty(property);
    if (!secret || !/^[0-9a-f]{64}$/.test(secret) || !matches_(tag, mac_(fields, secret)))
      return output_(null);

    // A project missing the bundled manifest must not appear ready to send.
    if (action !== "disconnect" && typeof Gmail === "undefined") return output_(null);
    const sender = Session.getEffectiveUser().getEmail();
    const recipient = properties.getProperty("KINDLE_ADDRESS");
    if (
      !sender || sender.length > 254 || !/^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+$/.test(sender) ||
      !recipient || recipient.length > 75 || !/^[a-zA-Z0-9_+-]+(\.[a-zA-Z0-9_+-]+)*@kindle\.com$/.test(recipient)
    ) return output_(null);

    const reply = (status) => {
      const data = ["pouch-reply-1", nonce, status, sender, recipient];
      return output_([...data, mac_(data, secret)]);
    };
    if (action === "check") return reply("ready");
    if (action === "send") {
      if (fields[5] !== sender || fields[6] !== recipient) return reply("changed");
      if (!validBook_(fields[7], fields[8])) return reply("invalid");
    }

    // Reserve the nonce durably before calling Gmail. A crash or a lost response
    // must not allow the same signed upload to run again, even concurrently.
    const lock = LockService.getScriptLock();
    // A second POST can be a transport retry while the first is still sending.
    if (!lock.tryLock(1000)) return reply("unknown");
    try {
      const now = Date.now();
      if (Math.abs(now - time) > WINDOW_MS || properties.getProperty(property) !== secret ||
          properties.getProperty("KINDLE_ADDRESS") !== recipient) return reply("changed");
      const recent = JSON.parse(properties.getProperty("RECENT_REQUESTS") || "[]")
        .filter(([expiry]) => expiry >= now);
      if (recent.some(([, id]) => id === nonce)) return reply("unknown");
      if (recent.length >= 100) return reply("quota");
      recent.push([time + WINDOW_MS, nonce]);
      properties.setProperty("RECENT_REQUESTS", JSON.stringify(recent));
      if (action === "disconnect") {
        properties.deleteProperty(property);
        return reply("disconnected");
      }
      const message = message_(sender, recipient, fields[7], fields[8]);
      try {
        const sent = Gmail.Users.Messages.send({}, "me", message);
        return reply(sent && sent.id ? "sent" : "unknown");
      } catch (_) {
        return reply("unknown");
      }
    } finally {
      lock.releaseLock();
    }
  } catch (_) {
    // Never log a submitted document, a key or a Google error payload.
    return output_(null);
  }
}

// Read only small slices of Pouch's stored ZIP. Never decompress an upload.
function validBook_(name, epub) {
  if (typeof name !== "string" || name.length > 256 || !name.endsWith(".epub") ||
      /[\\/\x00-\x1f\x7f]/.test(name) || typeof epub !== "string" || epub.length < 400 ||
      epub.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(epub)) return false;
  const padding = epub.endsWith("==") ? 2 : epub.endsWith("=") ? 1 : 0;
  const size = epub.length / 4 * 3 - padding;
  if (size > MAX_BYTES || epub.indexOf("=") !== (padding ? epub.length - padding : -1)) return false;
  function read(offset, length) {
    const from = Math.floor(offset / 3) * 4;
    const to = Math.ceil((offset + length) / 3) * 4;
    const bytes = Utilities.base64Decode(epub.slice(from, to));
    return bytes.slice(offset % 3, offset % 3 + length).map((b) => b & 255);
  }
  let offset = 0;
  for (const expected of ["mimetype", "META-INF/container.xml", "OEBPS/content.opf", "OEBPS/nav.xhtml", null]) {
    const header = read(offset, 30);
    const u16 = (n) => header[n] + 256 * header[n + 1];
    const u32 = (n) => u16(n) + 65536 * u16(n + 2);
    if (header.length !== 30 || u32(0) !== 0x04034b50 || u16(8) !== 0 ||
        u32(18) !== u32(22) || u16(26) > 64 || u16(28) !== 0) return false;
    const file = String.fromCharCode(...read(offset + 30, u16(26)));
    if (expected ? file !== expected : !/^OEBPS\/chapter(-001)?\.xhtml$/.test(file)) return false;
    offset += 30 + u16(26);
    if (file === "mimetype" && (u32(18) !== 20 ||
        String.fromCharCode(...read(offset, 20)) !== "application/epub+zip")) return false;
    offset += u32(18);
    if (offset > size - 22) return false;
  }
  return String.fromCharCode(...read(size - 22, 4)) === "PK\x05\x06";
}

function message_(sender, recipient, name, epub) {
  // Truncating a long title can leave an unpaired surrogate. Bound the MIME
  // header even for names that expand to many bytes when percent-encoded.
  const encoded = encodeURIComponent(name.replace(/[\ud800-\udfff]/gu, "_"))
    .replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16));
  const filename = encoded.length > 940 ? 'filename="Pouch.epub"' :
    encoded === name ? 'filename="' + name + '"' : "filename*=UTF-8''" + encoded;
  // The boundary contains a hyphen, which can never occur in standard base64.
  const lines = [
    "From: " + sender,
    "To: " + recipient,
    "Date: " + new Date().toUTCString().replace("GMT", "+0000"),
    "Subject: Pouch EPUB",
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="pouch-book"',
    "",
    "--pouch-book",
    "Content-Type: text/plain; charset=UTF-8",
    "",
    "Sent from Pouch.",
    "--pouch-book",
    "Content-Type: application/epub+zip",
    "Content-Disposition: attachment; " + filename,
    "Content-Transfer-Encoding: base64",
    "",
    epub.replace(/.{76}/g, "$&\r\n"),
    "--pouch-book--",
    "",
  ];
  return Utilities.newBlob(lines.join("\r\n"), "message/rfc822");
}
