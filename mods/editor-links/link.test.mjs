import assert from "node:assert/strict";
import test from "node:test";
import { functionsFrom } from "../../../../docs/tests/mod-view.mjs";

async function click(raw, { home = "/work", path = null, machine = "remote" } = {}) {
  const calls = [], requests = [];
  const source = { machine, tab: "tab", pane: "terminal", cwd: "/project" };
  const host = {
    async exec(command, args, { on }) {
      calls.push([on, command, ...args]);
      if (command === "sh") {
        if (home instanceof Error) throw home;
        return { code: 0, stdout: home };
      }
      return { code: 0 };
    },
    panes: () => [source],
    setShared(key, value) {
      assert.equal(key, "file-editor.open");
      requests.push(value);
    },
    run() {},
  };
  const { handleLink } = functionsFrom(new URL("./link.js", import.meta.url), host, ["handleLink"]);
  const result = await handleLink({ source, link: { kind: "file", raw, path } });
  return { result, calls, requests };
}

test("remote archives pass without contacting the machine, even with a line suffix", async () => {
  for (const raw of ["~/backup.zip", "~/backup.ZIP:12:5", "~/backup.zip#L3."]) {
    assert.deepEqual(await click(raw), { result: "pass", calls: [], requests: [] }, raw);
  }
});

test("a remote home path opens on its machine at the requested line and column", async () => {
  for (const [home, path] of [["/work space/", "/work space/src/a.js"], ["/", "/src/a.js"]]) {
    const { result, calls, requests } = await click("~/src/a.js:12:5", { home });
    assert.equal(result, "handled");
    assert.deepEqual(calls, [
      ["remote", "sh", "-c", 'printf %s "$HOME"'],
      ["remote", "test", "-f", path],
    ]);
    assert.equal(requests.length, 1);
    const request = requests[0];
    assert.equal(request.on, "remote");
    assert.equal(request.path, path);
    assert.deepEqual({ ...request.select }, { line: 12, start: 4, end: 4 });
  }
});

test("an unknown home passes without trying a path under the working folder", async () => {
  for (const home of ["", "relative", new Error("offline")]) {
    const { result, calls, requests } = await click("~/.zshrc", { home });
    assert.equal(result, "pass");
    assert.equal(calls.length, 1);
    assert.equal(requests.length, 0);
  }
  assert.deepEqual(await click("~other/file"), { result: "pass", calls: [], requests: [] });
});

test("a resolved local path still determines whether the file is supported", async () => {
  const outcome = await click("~/alias", { path: "/work/backup.zip", machine: null });
  assert.deepEqual(outcome, { result: "pass", calls: [], requests: [] });
});
