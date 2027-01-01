import { $ } from "bun";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

// The release build bumps the version in the child process. Read the resulting
// manifest, so the ZIP name always matches the extension it contains.
const flags = process.argv.includes("--bump") ? ["--bump"] : [];
await $`bun run package:chromium ${flags}`;
const { version } = await Bun.file("dist/chromium/pouch/manifest.json").json();
const dir = resolve("dist/kindle");
const exe = join(dir, "PouchKindle.exe");
await mkdir(dir, { recursive: true });
await $`go build -trimpath -buildvcs=false -ldflags="-s -w" -o ${exe} .`
  .cwd("kindle")
  .env({ ...process.env, GOOS: "windows", GOARCH: "amd64", CGO_ENABLED: "0" });

const goRoot = (await $`go env GOROOT`.cwd("kindle").quiet()).text().trim();
const modules = (
  await $`go list -m -f "{{.Dir}}" golang.org/x/oauth2 golang.org/x/sys`.cwd("kindle").quiet()
)
  .text()
  .trim()
  .split(/\r?\n/);
const notices = await Promise.all(
  [
    ["Go", join(goRoot, "LICENSE")],
    ["golang.org/x/oauth2", join(modules[0], "LICENSE")],
    ["golang.org/x/sys", join(modules[1], "LICENSE")],
    ["Effect", "node_modules/effect/LICENSE"],
    ["Valibot", "node_modules/valibot/LICENSE.md"],
  ].map(async ([name, path]) => `${name}\n\n${await readFile(path, "utf8")}`),
);
await writeFile(join(dir, "NOTICE.txt"), notices.join("\n\n"));

// zip updates old archives in place. Start fresh and name the inputs explicitly
// so an OAuth client JSON or other local file can never get swept in.
const archive = resolve(`dist/packages/pouch-kindle-windows-x64-${version}.zip`);
await rm(archive, { force: true });
await $`zip -qr ${archive} pouch`.cwd("dist/chromium");
await $`zip -qj ${archive} ${exe} ${join(dir, "NOTICE.txt")} LICENSE kindle/README.md`;
await copyFile(exe, "dist/packages/PouchKindle.exe");
console.log(`Created ${archive}`);
