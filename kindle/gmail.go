package main

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"strings"
	"time"
	"unicode"
)

const (
	gmailSend = "https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=media"
	epubType  = "application/epub+zip"
)

func validEPUB(data []byte) bool {
	book, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil || len(book.File) < 4 {
		return false
	}
	// Only accept Pouch's EPUB layout. Never extract the archive to disk.
	container, opf, chapter := false, false, false
	for _, entry := range book.File {
		switch entry.Name {
		case "META-INF/container.xml":
			container = true
		case "OEBPS/content.opf":
			opf = true
		case "OEBPS/chapter.xhtml", "OEBPS/chapter-001.xhtml":
			chapter = true
		}
	}
	if !container || !opf || !chapter {
		return false
	}
	first := book.File[0]
	if first.Name != "mimetype" || first.Method != zip.Store || first.UncompressedSize64 != uint64(len(epubType)) {
		return false
	}
	file, err := first.Open()
	if err != nil {
		return false
	}
	defer file.Close()
	content, err := io.ReadAll(io.LimitReader(file, int64(len(epubType)+1)))
	return err == nil && string(content) == epubType
}

func message(grant *connection, file request) *bytes.Buffer {
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	fmt.Fprintf(&body, "From: %s\r\nTo: %s\r\nDate: %s\r\nSubject: Pouch EPUB\r\n",
		grant.Sender, grant.Recipient, time.Now().Format(time.RFC1123Z))
	fmt.Fprintf(&body, "MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=%q\r\n\r\n", writer.Boundary())
	part, _ := writer.CreatePart(textproto.MIMEHeader{"Content-Type": {"text/plain; charset=utf-8"}})
	io.WriteString(part, "Sent from Pouch.")
	part, _ = writer.CreatePart(textproto.MIMEHeader{
		"Content-Type":              {epubType},
		"Content-Disposition":       {mime.FormatMediaType("attachment", map[string]string{"filename": file.FileName})},
		"Content-Transfer-Encoding": {"base64"},
	})
	// 57 bytes encode to one 76-character MIME line. The Gmail media upload
	// accepts the message directly, without a second layer of base64url.
	var line [78]byte
	for len(file.EPUB) > 0 {
		n := min(57, len(file.EPUB))
		base64.StdEncoding.Encode(line[:], file.EPUB[:n])
		size := base64.StdEncoding.EncodedLen(n)
		copy(line[size:], "\r\n")
		part.Write(line[:size+2])
		file.EPUB = file.EPUB[n:]
	}
	writer.Close()
	return &body
}

func (h *host) deliver(ctx context.Context, file request) string {
	if len(file.EPUB) > maxEPUB {
		return "size"
	}
	if !validSender(h.Grant.Sender) || !validEPUB(file.EPUB) || len(file.FileName) > 512 ||
		!strings.HasSuffix(file.FileName, ".epub") || strings.ContainsAny(file.FileName, `/\`) ||
		strings.IndexFunc(file.FileName, unicode.IsControl) >= 0 {
		return "invalid"
	}
	body := message(h.Grant, file)
	if body.Len() > 35<<20 {
		return "size"
	}
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, gmailSend, body)
	req.Header.Set("Content-Type", "message/rfc822")
	h.Grant.Token.SetAuthHeader(req)
	// A lost response can mean Gmail has already sent the message.
	res, err := h.http.Do(req)
	if err != nil {
		return "unknown"
	}
	defer res.Body.Close()
	switch res.StatusCode {
	case http.StatusOK:
		return "sent"
	case http.StatusUnauthorized:
		return "auth"
	case http.StatusTooManyRequests:
		return "quota"
	case http.StatusRequestEntityTooLarge:
		return "size"
	case http.StatusBadRequest, http.StatusForbidden:
		return "rejected"
	default:
		return "unknown"
	}
}
