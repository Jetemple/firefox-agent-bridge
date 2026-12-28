// Bookmarks: get_bookmarks lists or searches them, create_bookmark adds a
// bookmark or folder, update_bookmark renames, re-links or moves one, and
// remove_bookmark deletes one.
{
  const FF = (globalThis.FFBridge ??= {});
  FF.tools ??= {};

  const ROOT_ID = "root________";
  const DEFAULT_MAX = 200;

  // Every bookmark and folder, parents before their children. `folder` is the
  // path of the folder it sits in, `index` its place there. Separators have
  // nothing to show or edit, but they do take up an index.
  async function allEntries() {
    const [root] = await browser.bookmarks.getTree();
    const entries = [];
    const walk = (parent, path) => {
      for (const node of parent.children ?? []) {
        if (node.type === "separator") continue;
        const entry = { id: node.id, type: node.type, title: node.title, folder: path, parentId: node.parentId, index: node.index };
        if (node.type === "bookmark") entry.url = node.url;
        entries.push(entry);
        walk(node, pathOf(entry));
      }
    };
    walk(root, "");
    return entries;
  }

  function pathOf(entry) {
    return entry.folder ? `${entry.folder}/${entry.title}` : entry.title;
  }

  // Everything below a folder, at any depth.
  function contentsOf(entries, folderId) {
    const inside = new Set([folderId]);
    const contents = [];
    for (const entry of entries) {
      if (!inside.has(entry.parentId)) continue;
      inside.add(entry.id);
      contents.push(entry);
    }
    return contents;
  }

  function findEntry(entries, id) {
    const entry = entries.find((e) => e.id === id);
    if (!entry) throw FF.bridgeError("BOOKMARK_NOT_FOUND", `No bookmark or folder with id "${id}"`);
    return entry;
  }

  // Firefox's own top folders (toolbar, menu, other, mobile) can't be changed.
  function findEditable(entries, id) {
    const entry = findEntry(entries, id);
    if (entry.parentId === ROOT_ID) {
      throw FF.bridgeError("INVALID_ARGS", `"${entry.title}" is one of Firefox's built-in folders and can't be changed`);
    }
    return entry;
  }

  // A folder by id, path ("Bookmarks Toolbar/Work") or title, ignoring case.
  // Two folders can share a name: ask for the id rather than picking one.
  function resolveFolder(entries, query) {
    const wanted = String(query).trim().toLowerCase();
    const folders = entries.filter((e) => e.type === "folder");
    const byId = folders.find((f) => f.id === String(query).trim());
    if (byId) return byId;
    const byPath = folders.filter((f) => pathOf(f).toLowerCase() === wanted);
    const matches = byPath.length ? byPath : folders.filter((f) => f.title.toLowerCase() === wanted);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      const options = matches.map((f) => `${f.id} (${pathOf(f)})`).join(", ");
      throw FF.bridgeError("INVALID_ARGS", `Several bookmark folders match "${query}", pass one id instead: ${options}`);
    }
    throw FF.bridgeError("INVALID_ARGS", `No bookmark folder "${query}"`);
  }

  // normalizeUrl puts https:// in front of a scheme it doesn't know, which
  // would save a broken link for mailto: or javascript:. Refuse those instead.
  function bookmarkUrl(input) {
    const url = FF.normalizeUrl(input);
    const hasScheme = /^[a-z][a-z0-9+.-]*:(?!\d)/i.test(input.trim());
    if (hasScheme && url !== input.trim()) throw FF.bridgeError("INVALID_ARGS", `Can't bookmark this kind of URL: ${input}`);
    try {
      new URL(url);
    } catch {
      throw FF.bridgeError("INVALID_ARGS", `Not a valid URL: ${input}`);
    }
    return url;
  }

  FF.tools.get_bookmarks = async (args) => {
    let entries = await allEntries();
    if (args.folder != null) entries = contentsOf(entries, resolveFolder(entries, args.folder).id);
    const words = (args.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    const found = entries.filter((e) => {
      const text = `${e.title} ${e.url ?? ""}`.toLowerCase();
      return words.every((word) => text.includes(word));
    });
    return { bookmarks: found.slice(0, args.max ?? DEFAULT_MAX), total: found.length };
  };

  FF.tools.create_bookmark = async (args) => {
    if (args.url == null && !args.title?.trim()) {
      throw FF.bridgeError("INVALID_ARGS", "Pass a url for a bookmark, or only a title for a folder");
    }
    const details = args.url != null ? { type: "bookmark", url: bookmarkUrl(args.url) } : { type: "folder" };
    details.title = args.title ?? details.url;
    if (args.folder != null) details.parentId = resolveFolder(await allEntries(), args.folder).id;
    const created = await browser.bookmarks.create(details);
    return { created: findEntry(await allEntries(), created.id) };
  };

  FF.tools.update_bookmark = async (args) => {
    if ([args.title, args.url, args.folder, args.index].every((change) => change == null)) {
      throw FF.bridgeError("INVALID_ARGS", "Nothing to change: pass title, url, folder or index");
    }
    const entries = await allEntries();
    const before = findEditable(entries, args.id);
    if (args.url != null && before.type === "folder") throw FF.bridgeError("INVALID_ARGS", "A folder has no URL to change");
    const changes = {};
    if (args.title != null) changes.title = args.title;
    if (args.url != null) changes.url = bookmarkUrl(args.url);
    const parentId = args.folder != null ? resolveFolder(entries, args.folder).id : before.parentId;

    // Move first: Firefox refuses to put a folder inside itself, and then
    // nothing else has changed yet.
    if (parentId !== before.parentId || args.index != null) {
      await browser.bookmarks.move(before.id, { parentId, ...(args.index != null ? { index: args.index } : {}) });
    }
    if (Object.keys(changes).length) await browser.bookmarks.update(before.id, changes);
    return { before, after: findEntry(await allEntries(), before.id) };
  };

  // Returns everything it deleted, so a mistake can be put back.
  FF.tools.remove_bookmark = async (args) => {
    const entries = await allEntries();
    const entry = findEditable(entries, args.id);
    const contents = contentsOf(entries, entry.id);
    if (contents.length && !args.recursive) {
      throw FF.bridgeError(
        "FOLDER_NOT_EMPTY",
        `"${entry.title}" holds ${contents.length} item(s); pass recursive to delete them too`,
      );
    }
    if (args.recursive) await browser.bookmarks.removeTree(entry.id);
    else await browser.bookmarks.remove(entry.id);
    return { removed: [entry, ...contents] };
  };
}
