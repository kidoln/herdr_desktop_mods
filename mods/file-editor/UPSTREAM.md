# Vendored: the `file-editor` mod

`mods/file-editor/` and `mods/editor-links/` are copied from the
third-party [Herdr Power Tools](https://github.com/stefanoginella/herdr-powertools)
package of the same name, so this repository alone is enough to install the
editor — nothing else has to be fetched. One line differs from upstream, and only
one: the tab menu's **Open History** is off (see below).

    repository  github.com/stefanoginella/herdr-powertools
    path        packages/file-editor/mods/{file-editor,editor-links}
    commit      9211d2929e2db74cf32f39b9d6ef33fb53886297  (2026-12-21)
    subject     fix(file-editor): restrict HTML assets and image decoding (#141)
    license     Apache License 2.0 (see LICENSE in this folder)

Copyright 2026 Stefano Ginella. `shortcut.js` is copied from Herdr's `sheet-side`
`menus.js` (version 0.1.19, Apache-2.0), as its header says. This repository's
`NOTICE` lists both.

`mod.json` keeps `"place": "none"`: the mod puts itself nowhere. The layout shows
it, the Files panel and the diff pane split it in, and `editor-links` is named in
the layout's root `link_handlers` (Herdr adds that by itself the first time the
handler runs).

## The one local change

An editor file tab's right-click menu would offer **Open History** when a
`git-diff` mod is installed (`main.js` checks for `mods/git-diff/mod.json`,
which this repository has), and it publishes `git-diff.open`
`{root, on, source: {kind: "history", path}}`. The `git-diff` here reads only
`git.diff`, so the pane it split in stayed on the last comparison: a dead menu
item. `HISTORY = false` beside the `DIFF` constants turns the item off, and
`history()` is left in place — flip that flag back the day this `git-diff` reads
`git-diff.open`. Nothing else in either mod differs from upstream; a `diff -r`
against the same commit shows just this.

## Local default: Markdown preview

A newly opened Markdown file (`.md`, `.markdown`, `.mdx`) starts in the rendered
preview instead of the text editor (`main.js`, `load()`: `o.preview ?? previews.format(o.path) === "markdown"`).
Restored tabs keep their stored `preview` value, and an explicit request still wins.
The diff pane's Open button (`mods/git-diff/main.js`) asks for `preview: true` for Markdown
instead of selecting a line, so it lands on the preview too (even from text mode).

## Not upstream

- `gpui-kit.d.ts` and `jsconfig.json` are written by Herdr on start; they are
  ignored by git and are not part of the upstream package.
- `upstream-keys.json` is the package's own `keys.json` (see below); `local.patch`
  is the one local change above, as a patch.
- `UPSTREAM.md` and `LICENSE` are this repository's, for provenance.

## Keys

The editor's keys are not picked up from a mod folder: they belong in the config
folder's `keys.json`, under `"mod:file-editor"` and `"mod:file-editor > Input"`
(the second one keeps `Cmd+W` and the other bindings alive while a text field has
the keyboard). `upstream-keys.json` is that fragment, exactly as upstream ships
it. Merge it by hand, or:

```sh
cd ~/.config/herdr-app
python3 - <<'PY'
import json
keys = json.load(open("keys.json"))
frag = json.load(open("mods/file-editor/upstream-keys.json"))
for section, bindings in frag.items():
    keys.setdefault(section, {}).update(bindings)
json.dump(keys, open("keys.json", "w"), indent=2, ensure_ascii=False)
open("keys.json", "a").write("\n")
PY
```

## Updating

Upstream releases; this copy does not follow on its own. To take a new version:

```sh
git clone https://github.com/stefanoginella/herdr-powertools /tmp/powertools
cd /tmp/powertools && git checkout <commit>
P=/tmp/powertools/packages/file-editor
cd ~/.config/herdr-app
rsync -a --delete --exclude UPSTREAM.md --exclude LICENSE --exclude local.patch \
  --exclude upstream-keys.json "$P/mods/file-editor/" mods/file-editor/
rsync -a --delete "$P/mods/editor-links/" mods/editor-links/
cp "$P/keys.json" mods/file-editor/upstream-keys.json
git apply mods/file-editor/local.patch      # from a checkout: the Open History flag
# not a git checkout? patch -p1 < mods/file-editor/local.patch
herdr-app check mods/file-editor
herdr-app check mods/editor-links
```

Then update the commit above, regenerate `local.patch` if upstream moved the lines
(`diff -u` against the new `main.js`, which is what the file is), diff the new
`upstream-keys.json` against the merged sections of `keys.json` (a new key is not
added by itself), and say what changed in the commit message. `rsync --delete`
with those four exclusions is what keeps the update a mirror instead of a merge.

