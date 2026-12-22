import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { functionsFrom } from "../../../../docs/tests/mod-view.mjs";

test("the HTML server checks project assets locally and in the remote shell", () => {
  const helper = fileURLToPath(new URL("./html-preview.py", import.meta.url));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const input = String.raw`
import http.client, os, runpy, subprocess, sys, tempfile, threading
from pathlib import Path
from urllib.parse import urlsplit

preview = runpy.run_path(sys.argv[1])
Project, Server = preview["Project"], preview["Server"]

class LocalShell(Project):
    # Run the same remote commands without a second core.
    def command(self, *args):
        return list(args)

def check(project, static):
    with Server(project, static) as server:
        def get(path, cookie=None):
            client = http.client.HTTPConnection(*server.server_address, timeout=5)
            try:
                client.request("GET", path, headers={"Cookie": cookie} if cookie else {})
                response = client.getresponse()
                return response.status, response.headers, response.read()
            finally:
                client.close()

        thread = threading.Thread(target=server.serve_forever, args=(0.02,))
        thread.start()
        try:
            page = urlsplit(server.url)
            assert get(page.path)[0] == 404
            status, headers, body = get(page.path + "?" + page.query)
            assert status == 200 and body == (b"draft" if static else b"saved")
            assert headers.get("Content-Security-Policy") == (preview["CSP"] if static else None)
            cookie = headers["Set-Cookie"].split(";")[0]
            for path, mime in files.items():
                status, headers, body = get("/" + path, cookie)
                if static and mime in ("text/javascript", "application/json", "application/wasm"):
                    mime = None
                assert status == (200 if mime else 404), (path, status, static, project.machine)
                if mime:
                    assert headers["Content-Type"] == mime and body == b"asset", path
        finally:
            server.shutdown()
            thread.join()

with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp).resolve() / "project"
    page = root / ".build/site/.index.html"
    page.parent.mkdir(parents=True)
    subprocess.run(["git", "init", "-q", str(root)], check=True)
    page.write_bytes(b"saved")
    draft = root.parent / "draft.html"
    draft.write_bytes(b"draft")
    files = {
        "style.CSS": "text/css", ".build/site/assets/logo.png": "image/png", "font.woff2": "font/woff2",
        "main.mjs": "text/javascript", "app.js": "text/javascript", "data.json": "application/json",
        "module.wasm": "application/wasm", ".env": None, "source.py": None, ".hidden.css": None,
        ".build/other/style.css": None, ".build/site/.keys/file.css": None, ".build/site/.hidden.css": None,
        ".git/file.css": None, "assets/config.json.bak": None,
    }
    for path in files:
        (root / path).parent.mkdir(parents=True, exist_ok=True)
        (root / path).write_bytes(b"asset")
    files.update({".git/config": None, "%2ehidden.css": None, "%2e%2e/style.CSS": None})
    readers = [(Project, "")]
    if os.name != "nt":
        readers.append((LocalShell, "shell"))
        (root / "public").symlink_to(".build/site", target_is_directory=True)
        (root.parent / "outside.css").write_bytes(b"asset")
        for alias, target in [("hidden.css", ".hidden.css"), ("private.css", ".git/file.css"),
                              ("wrong.css", "source.py"), ("outside.css", "../outside.css"),
                              ("linked.css", "style.CSS")]:
            (root / alias).symlink_to(target)
            files[alias] = "text/css" if alias == "linked.css" else None
    for reader, machine in readers:
        for static in (True, False):
            check(reader(str(page), machine, draft if static else None), static)
            if os.name != "nt":
                linked = reader(str(root / "public" / page.name), machine, draft if static else None)
                check(linked, static)
        hidden = root / ".html"
        hidden.write_bytes(b"saved")
        project = reader(str(hidden), machine)
        assert project.read(".html", False) == (b"saved", "text/html")
`;
  execFileSync(process.platform === "win32" ? "python" : "python3", ["-B", "-", helper], { input, env });
});

function images(size, detected) {
  const calls = [];
  const ok = (stdout = "") => ({ code: 0, stdout });
  const host = {
    app: () => ({ platform: detected ? "macos" : "linux" }), appHome: () => "home", performance,
    mkdir: async () => {}, unlink: async () => {}, sh: async () => ok(),
    exec: async (cmd, args) => {
      if (cmd === "mktemp") return ok("home/cache");
      if (cmd === "sh") return ok("100 1");
      if (cmd === "rm") return ok();
      if (cmd === "od") return ok("137 80 78 71 13 10 26 10 0 0 0 13 73 72 68 82 0 0 0 24 0 0 0 18");
      calls.push([cmd, ...args]);
      if (cmd === "sips") return ok(`pixelWidth: ${size[0]}\npixelHeight: ${size[1]}\nformat: ${detected}`);
      if (cmd === "magick") return ok(size.join(" "));
      throw new Error(cmd);
    },
  };
  const preview = functionsFrom(new URL("./preview.js", import.meta.url), host, ["readMedia", "readMarkdownImage"]);
  return {
    calls,
    full: (path = "photo.JPG") => preview.readMedia(path, null, "image", { size: 100, key: "100 1" }),
    inline: () => preview.readMarkdownImage("docs", "docs/photo.JPG", null, () => true, performance.now() + 20000),
  };
}

test("both ImageMagick commands use the selected decoder and cache limits", async () => {
  for (const [mode, memory, disk] of [["full", "1GiB", "2GiB"], ["inline", "256MiB", "0"]]) {
    const preview = images([640, 480]);
    await preview[mode]();
    const limits = ["-limit", "memory", memory, "-limit", "map", memory, "-limit", "disk", disk];
    const first = "jpeg:home/cache/file.jpg[0]";
    assert.deepEqual(preview.calls, [
      ["magick", "identify", ...limits, "-ping", "-format", "%w %h", first],
      ["magick", ...limits, first, "-resize", "2400x2400>", "home/cache/image.png"],
    ]);
  }
});

test("a full preview accepts a 48 megapixel photo and both readers stop before oversized conversions", async () => {
  for (const detected of [undefined, "jpeg"]) {
    const photo = images([8000, 6000], detected);
    assert.equal((await photo.full()).width, 8000);
    assert.equal(photo.calls.length, 2);
    const inline = images([8000, 6000], detected);
    await assert.rejects(inline.inline(), /40 megapixel/);
    assert.equal(inline.calls.length, 1);
    const large = images([8001, 8000], detected);
    await assert.rejects(large.full(), /64 megapixel/);
    assert.equal(large.calls.length, 1);
  }
});

test("a mismatched macOS format skips sips conversion and keeps the requested decoder", async () => {
  const preview = images([640, 480], "jpeg");
  await preview.full("photo.PNG");
  assert.deepEqual(preview.calls.map(call => call[0]), ["sips", "magick", "magick"]);
  for (const call of preview.calls.slice(1)) assert.ok(call.includes("png:home/cache/file.png[0]"));
});

test("sips accepts both extensions for a HEIF image", async () => {
  for (const path of ["photo.heif", "photo.heic"]) {
    const preview = images([640, 480], "heif");
    await preview.full(path);
    assert.deepEqual(preview.calls.map(call => call[0]), ["sips", "sips"]);
  }
});
