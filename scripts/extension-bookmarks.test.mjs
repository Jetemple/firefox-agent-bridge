// Bookmarks (tools/bookmarks.js), loaded into a sandbox with a stubbed browser
// that keeps a small in-memory bookmark tree.
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const EXT = resolve(dirname(fileURLToPath(import.meta.url)), "../firefox-extension");
const j = (v) => JSON.parse(JSON.stringify(v));

const folder = (id, title, children = []) => ({ id, type: "folder", title, children });
const bookmark = (id, title, url) => ({ id, type: "bookmark", title, url });

function fakeFirefox() {
  const root = folder("root________", "", [
    folder("menu________", "Bookmarks Menu", [
      folder("dev1", "Dev", [
        bookmark("rust", "The Rust Book", "https://doc.rust-lang.org/book/"),
        { id: "sep", type: "separator", title: "", url: "data:" },
        folder("js", "JS", [bookmark("mdn", "MDN", "https://developer.mozilla.org/")]),
      ]),
    ]),
    folder("toolbar_____", "Bookmarks Toolbar", [
      folder("dev2", "dev", []),
      bookmark("news", "News", "https://news.example/"),
    ]),
    folder("unfiled_____", "Other Bookmarks", []),
  ]);
  const calls = [];
  // Finds a node and stamps parentId and index on the way, as the real API reports it.
  const locate = (id, parent = root) => {
    for (const [index, node] of (parent.children ?? []).entries()) {
      Object.assign(node, { parentId: parent.id, index });
      const hit = node.id === id ? { node, parent } : locate(id, node);
      if (hit) return hit;
    }
    return null;
  };
  const parentOf = (id) => (id === root.id ? root : locate(id).node);
  const detach = (id) => {
    const { node, parent } = locate(id);
    parent.children = parent.children.filter((n) => n !== node);
    return node;
  };
  const api = {
    getTree: async () => {
      locate("no such id");
      return [j(root)];
    },
    create: async ({ parentId = "unfiled_____", ...details }) => {
      const node = { id: "new1", ...details, ...(details.type === "folder" ? { children: [] } : {}) };
      parentOf(parentId).children.push(node);
      return { ...node, parentId };
    },
    update: async (id, changes) => Object.assign(locate(id).node, changes),
    move: async (id, { parentId, index = Infinity }) => {
      if (id === parentId || locate(parentId, locate(id).node)) throw new Error("Cannot insert a folder into itself");
      const node = detach(id);
      parentOf(parentId).children.splice(index, 0, node);
    },
    remove: async (id) => detach(id),
    removeTree: async (id) => detach(id),
  };
  const logged = Object.fromEntries(
    Object.entries(api).map(([name, fn]) => [
      name,
      async (...args) => {
        if (name !== "getTree") calls.push([name, ...j(args)]);
        return fn(...args);
      },
    ]),
  );
  const sandbox = { browser: { bookmarks: logged }, console, URL };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const f of ["tools/navigate.js", "tools/bookmarks.js"]) {
    vm.runInContext(readFileSync(resolve(EXT, f), "utf8"), sandbox, { filename: f });
  }
  const FF = sandbox.FFBridge;
  FF.bridgeError = (code, message) => Object.assign(new Error(message), { code });
  return { tools: FF.tools, calls };
}

const ids = (res) => j(res.bookmarks.map((b) => b.id));

test("get_bookmarks lists everything but separators, with folder paths", async () => {
  const { tools } = fakeFirefox();
  const res = await tools.get_bookmarks({});
  assert.deepEqual(ids(res), [
    "menu________", "dev1", "rust", "js", "mdn", "toolbar_____", "dev2", "news", "unfiled_____",
  ]);
  assert.deepEqual(j(res.bookmarks.find((b) => b.id === "mdn")), {
    id: "mdn", type: "bookmark", title: "MDN", url: "https://developer.mozilla.org/",
    folder: "Bookmarks Menu/Dev/JS", parentId: "js", index: 0,
  });
  // The separator between them isn't listed, but it holds index 1.
  assert.equal(res.bookmarks.find((b) => b.id === "js").index, 2);
});

test("get_bookmarks needs every word, in the title or the URL, and reports the full total", async () => {
  const { tools } = fakeFirefox();
  assert.deepEqual(ids(await tools.get_bookmarks({ query: "BOOK rust-lang" })), ["rust"]);
  assert.deepEqual(ids(await tools.get_bookmarks({ query: "rust mozilla" })), []);
  const cut = await tools.get_bookmarks({ max: 2 });
  assert.equal(cut.bookmarks.length, 2);
  assert.equal(cut.total, 9);
});

test("a folder is found by id, path or title; a shared title asks for the id", async () => {
  const { tools } = fakeFirefox();
  for (const name of ["dev1", "bookmarks menu/dev"]) {
    assert.deepEqual(ids(await tools.get_bookmarks({ folder: name })), ["rust", "js", "mdn"]);
  }
  assert.deepEqual(ids(await tools.get_bookmarks({ folder: "js" })), ["mdn"]);
  await assert.rejects(tools.get_bookmarks({ folder: "Dev" }), /dev1 \(Bookmarks Menu\/Dev\), dev2 \(Bookmarks Toolbar\/dev\)/);
  await assert.rejects(tools.get_bookmarks({ folder: "News" }), /No bookmark folder "News"/);
});

test("create_bookmark adds a bookmark or, without a url, a folder", async () => {
  const added = await fakeFirefox().tools.create_bookmark({ url: "example.com", folder: "JS" });
  assert.deepEqual(j(added.created), {
    id: "new1", type: "bookmark", title: "https://example.com", url: "https://example.com",
    folder: "Bookmarks Menu/Dev/JS", parentId: "js", index: 1,
  });
  const made = await fakeFirefox().tools.create_bookmark({ title: "Later" });
  assert.equal(made.created.type, "folder");
  assert.equal(made.created.folder, "Other Bookmarks");
});

test("URLs that would be saved broken are refused before anything changes", async () => {
  const { tools, calls } = fakeFirefox();
  for (const url of ["mailto:a@b.com", "javascript:alert(1)", "chrome://browser", "http://"]) {
    await assert.rejects(tools.create_bookmark({ url }), (err) => err.code === "INVALID_ARGS", url);
    await assert.rejects(tools.update_bookmark({ id: "news", url, folder: "JS" }), (err) => err.code === "INVALID_ARGS", url);
  }
  await assert.rejects(tools.create_bookmark({}), /Pass a url/);
  assert.deepEqual(calls, []);
  assert.equal((await tools.create_bookmark({ url: "localhost:8080/x" })).created.url, "https://localhost:8080/x");
});

test("update_bookmark changes only what was passed and returns before and after", async () => {
  const { tools, calls } = fakeFirefox();
  const res = await tools.update_bookmark({ id: "news", title: "Daily" });
  assert.deepEqual(calls, [["update", "news", { title: "Daily" }]]);
  assert.equal(res.before.title, "News");
  assert.equal(res.after.title, "Daily");
  assert.equal(res.after.url, "https://news.example/");
});

test("update_bookmark moves between folders, and leaves one already there in place", async () => {
  const { tools, calls } = fakeFirefox();
  const res = await tools.update_bookmark({ id: "news", folder: "JS" });
  assert.equal(res.after.folder, "Bookmarks Menu/Dev/JS");
  await tools.update_bookmark({ id: "news", folder: "JS" });
  assert.deepEqual(calls, [["move", "news", { parentId: "js" }]]);
});

test("update_bookmark reorders within a folder, or places it in a new one", async () => {
  const { tools, calls } = fakeFirefox();
  const res = await tools.update_bookmark({ id: "news", index: 0 });
  assert.equal(res.before.index, 1);
  assert.equal(res.after.index, 0);
  await tools.update_bookmark({ id: "news", folder: "JS", index: 0 });
  assert.deepEqual(calls, [
    ["move", "news", { parentId: "toolbar_____", index: 0 }],
    ["move", "news", { parentId: "js", index: 0 }],
  ]);
});

test("update_bookmark that can't move changes nothing", async () => {
  const { tools, calls } = fakeFirefox();
  await assert.rejects(tools.update_bookmark({ id: "dev1", title: "Renamed", folder: "JS" }), /into itself/);
  assert.deepEqual(calls.map((c) => c[0]), ["move"]);
  await assert.rejects(tools.update_bookmark({ id: "js", url: "x.com" }), /no URL/);
  await assert.rejects(tools.update_bookmark({ id: "news" }), /Nothing to change/);
  await assert.rejects(tools.update_bookmark({ id: "gone", title: "x" }), (err) => err.code === "BOOKMARK_NOT_FOUND");
});

test("remove_bookmark returns what it deleted and guards folders with contents", async () => {
  const { tools, calls } = fakeFirefox();
  assert.deepEqual(j((await tools.remove_bookmark({ id: "news" })).removed.map((b) => b.url)), ["https://news.example/"]);
  await assert.rejects(tools.remove_bookmark({ id: "dev1" }), (err) => err.code === "FOLDER_NOT_EMPTY" && /holds 3/.test(err.message));
  assert.deepEqual(calls, [["remove", "news"]]);
  const res = await tools.remove_bookmark({ id: "dev1", recursive: true });
  assert.deepEqual(j(res.removed.map((b) => b.id)), ["dev1", "rust", "js", "mdn"]);
  assert.deepEqual(calls[1], ["removeTree", "dev1"]);
});

test("Firefox's built-in folders can't be edited or deleted", async () => {
  const { tools, calls } = fakeFirefox();
  await assert.rejects(tools.update_bookmark({ id: "toolbar_____", title: "x" }), /built-in/);
  await assert.rejects(tools.remove_bookmark({ id: "menu________", recursive: true }), /built-in/);
  assert.deepEqual(calls, []);
});
