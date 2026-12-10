/**
 * Unlocking a device, and keeping notes the same on every unlocked device.
 *
 * One passcode does both jobs. Stretched, it is the key a device keeps once it
 * has been unlocked. That key opens the Bulletins page, decrypts the address
 * of the notes store, and is the credential the store asks for. This file
 * holds a salt, the hash of the key, and the encrypted address. It never holds
 * the passcode, the key, or the address in the clear, because every file in
 * this repository is served publicly.
 *
 * Notes are saved in localStorage first, so a page works offline. The store
 * is a reconciler on top: each device sends what it has, the store merges it
 * with what the other devices sent, and the device takes the result.
 *
 * A picture pasted into a note is kept here too. The note holds its id.
 */
(function () {
  'use strict';

  var KEY_NAME = 'christianity.bulletins.key';
  var SALT = '4b7ba37a91f4ac42ce6e479ed161e991';
  var VERIFIER = '405d6cc1f1081b1d2a04c128e3918195f690f4ed74e1ee6d33af67efd0017403';
  var ROUNDS = 310000;
  var WHERE_IV = 'af04f472cdbb88d1ab9b8535';
  var WHERE = 'c08bea39121b813fc9077dc792ee2323deb206b46667a1bacea4aac0a91dad5d75dafa40b28fa97c1a03053f099f56bf6c9971198058a3d77a5967c7';

  var PUSH_MS = 3000;
  var PULL_MS = 30000;
  var BEACON_MAX = 60000;   // a request that outlives the page may carry about 64 KB

  var SYNCED = 'Synced';
  var SYNCING = 'Syncing';
  var WAITING = 'Not synced yet. Trying again.';
  var DENIED = 'Not synced. The passcode on this device is out of date.';
  var LOCAL = 'Saved on this device only.';

  function toHex(buffer) {
    return Array.prototype.map.call(new Uint8Array(buffer), function (b) {
      return ('0' + b.toString(16)).slice(-2);
    }).join('');
  }

  function fromHex(hex) {
    var out = new Uint8Array(hex.length / 2);
    for (var i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
    return out;
  }

  function subtle() {
    return window.crypto && window.crypto.subtle;
  }

  // Phones capitalise and add spaces; neither should fail a correct passcode.
  function tidy(passcode) {
    return passcode.trim().toLowerCase().replace(/[\s_-]+/g, '-');
  }

  function stretch(passcode) {
    return subtle().importKey('raw', new TextEncoder().encode(tidy(passcode)), 'PBKDF2', false, ['deriveBits'])
      .then(function (key) {
        return subtle().deriveBits(
          { name: 'PBKDF2', hash: 'SHA-256', salt: fromHex(SALT), iterations: ROUNDS }, key, 256);
      })
      .then(toHex);
  }

  function matches(key) {
    if (!/^[0-9a-f]{64}$/.test(key || '')) return Promise.resolve(false);
    return subtle().digest('SHA-256', fromHex(key)).then(function (hash) {
      return toHex(hash) === VERIFIER;
    });
  }

  // The address of the notes store, or null if it cannot be read.
  function where(key) {
    return subtle().importKey('raw', fromHex(key), 'AES-GCM', false, ['decrypt'])
      .then(function (aes) {
        return subtle().decrypt({ name: 'AES-GCM', iv: fromHex(WHERE_IV) }, aes, fromHex(WHERE));
      })
      .then(function (plain) { return new TextDecoder().decode(plain); })
      .catch(function () { return null; });
  }

  function remembered() {
    try { return localStorage.getItem(KEY_NAME); } catch (e) { return null; }
  }

  function device(key) {
    return matches(key).then(function (ok) {
      if (!ok) return null;
      return where(key).then(function (base) { return { key: key, base: base }; });
    });
  }

  // Resolves to { key, base } on an unlocked device, otherwise to null.
  function unlocked() {
    if (!subtle()) return Promise.resolve(null);
    return device(remembered()).catch(function () { return null; });
  }

  // Resolves to { key, base } if the passcode is right, otherwise to null.
  // Rejects if this browser cannot do the arithmetic.
  function unlock(passcode) {
    if (!subtle()) return Promise.reject(new Error('no crypto'));
    return stretch(passcode).then(device).then(function (found) {
      if (found) {
        try { localStorage.setItem(KEY_NAME, found.key); } catch (e) { /* this visit only */ }
        sendPictures();
      }
      return found;
    });
  }

  function lock() {
    try { localStorage.removeItem(KEY_NAME); } catch (e) { /* nothing stored */ }
  }

  // Prepare a new passcode on an unlocked device. This device already holds
  // the key, so it can read the store address and seal it again under the new
  // passcode, without the old passcode. It returns the four values for sync.js
  // and the VERIFIER for worker.js, to be written into those files and pushed.
  // It changes nothing on this device: every device unlocks again afterward.
  // Resolves to null if this device is locked.
  function rekey(newTyped) {
    if (!subtle()) return Promise.reject(new Error('no crypto'));
    var key = remembered();
    if (!/^[0-9a-f]{64}$/.test(key || '')) return Promise.resolve(null);
    return where(key).then(function (address) {
      if (address == null) return null;
      var salt = window.crypto.getRandomValues(new Uint8Array(16));
      var iv = window.crypto.getRandomValues(new Uint8Array(12));
      return subtle().importKey('raw', new TextEncoder().encode(tidy(newTyped)), 'PBKDF2', false, ['deriveBits'])
        .then(function (base) {
          return subtle().deriveBits(
            { name: 'PBKDF2', hash: 'SHA-256', salt: salt, iterations: ROUNDS }, base, 256);
        })
        .then(function (bits) {
          return Promise.all([
            subtle().digest('SHA-256', bits).then(toHex),
            subtle().importKey('raw', bits, 'AES-GCM', false, ['encrypt']).then(function (aes) {
              return subtle().encrypt({ name: 'AES-GCM', iv: iv }, aes, new TextEncoder().encode(address));
            })
          ]).then(function (res) {
            return { SALT: toHex(salt), VERIFIER: res[0], WHERE_IV: toHex(iv), WHERE: toHex(res[1]) };
          });
        });
    });
  }

  function usable(item) {
    return !!item && typeof item.id === 'string' && item.id !== '';
  }

  // The same list whatever order it is in.
  function canon(list) {
    return JSON.stringify(list.slice().sort(function (a, b) {
      return String(a && a.id) < String(b && b.id) ? -1 : 1;
    }));
  }

  /**
   * Keep one list level with the store.
   *
   *   device  what unlocked() resolved to, or null for a device that is locked
   *   path    the store's route, such as /api/notes
   *   field   the name the list goes under, such as books
   *   read    returns the list as this device has it
   *   write   takes the merged list; the second argument says whether its
   *           content differs from what read returned
   *   merge   combines two lists, newest version of each item winning
   *   note    an element that shows whether the notes are level
   *
   * Returns { changed, now, stop }. Call changed after every local save.
   */
  function sync(opts) {
    var note = opts.note;
    var on = !!(opts.device && opts.device.base && window.fetch);
    var busy = false, queued = false, dirty = false, edits = 0;
    var timer = null, poll = null;

    function say(text) { if (note) note.textContent = text; }

    if (!on) {
      say(LOCAL);
      return { changed: function () {}, now: function () {}, stop: function () { say(''); } };
    }

    function body() {
      var out = { version: 1 };
      out[opts.field] = opts.read();
      return JSON.stringify(out);
    }

    function send(method, payload, outlive) {
      var init = {
        method: method,
        cache: 'no-store',
        headers: { 'authorization': 'Bearer ' + opts.device.key }
      };
      if (payload) {
        init.body = payload;
        init.headers['content-type'] = 'application/json';
        if (outlive && payload.length < BEACON_MAX) init.keepalive = true;
      }
      return fetch(opts.device.base + opts.path, init).then(function (r) {
        if (r.status === 401 || r.status === 403) {
          stop();
          say(DENIED);
          throw new Error('denied');
        }
        if (!r.ok) throw new Error(String(r.status));
        return r.json();
      });
    }

    // Take the store's list in. Returns true if this device still holds
    // something the store does not have, or has an older version of.
    function adopt(remote) {
      var theirs = remote && Array.isArray(remote[opts.field]) ? remote[opts.field] : [];
      var mine = opts.read();
      var merged = opts.merge(mine, theirs);
      if (JSON.stringify(merged) !== JSON.stringify(mine)) {
        opts.write(merged, canon(merged) !== canon(mine));
      }
      var seen = {};
      theirs.forEach(function (x) { if (usable(x)) seen[x.id] = x.updatedAt || 0; });
      return merged.some(function (x) {
        return usable(x) && (!(x.id in seen) || (x.updatedAt || 0) > seen[x.id]);
      });
    }

    function round(push, outlive) {
      return send(push ? 'PUT' : 'GET', push ? body() : null, outlive).then(function (remote) {
        var ahead = adopt(remote);
        // The store answers a PUT with the merged list, so one PUT settles it.
        if (ahead && !push) return round(true, outlive);
      });
    }

    function exchange(outlive) {
      if (!on) return;
      if (busy) { queued = true; return; }
      if (timer) { clearTimeout(timer); timer = null; }
      busy = true;
      var push = dirty;
      var at = edits;
      dirty = false;
      if (push) say(SYNCING);
      round(push, outlive).then(function () {
        if (edits !== at) dirty = true;      // edited while the request was out
        if (on) say(dirty ? SYNCING : SYNCED);
      }, function () {
        if (push || edits !== at) dirty = true;
        if (on) say(WAITING);
      }).then(function () {
        busy = false;
        if (!on) return;
        if (queued) { queued = false; exchange(); }
        else if (dirty && !timer) timer = setTimeout(exchange, PUSH_MS);
      });
    }

    function changed() {
      if (!on) return;
      edits++;
      dirty = true;
      say(SYNCING);
      if (timer) clearTimeout(timer);
      timer = setTimeout(exchange, PUSH_MS);
    }

    function seen() {
      if (document.visibilityState === 'visible') exchange();
      else if (dirty) exchange(true);        // leaving: send now, not in three seconds
    }

    function online() { exchange(); }

    function stop() {
      on = false;
      if (timer) clearTimeout(timer);
      if (poll) clearInterval(poll);
      document.removeEventListener('visibilitychange', seen);
      window.removeEventListener('pagehide', seen);
      window.removeEventListener('focus', online);
      window.removeEventListener('online', online);
      say('');
    }

    poll = setInterval(function () {
      if (document.visibilityState === 'visible') exchange();
    }, PULL_MS);
    document.addEventListener('visibilitychange', seen);
    window.addEventListener('pagehide', seen);
    window.addEventListener('focus', online);
    window.addEventListener('online', online);

    exchange();
    return { changed: changed, now: function () { exchange(); }, stop: stop };
  }

  // ---- pictures ------------------------------------------------------------
  // A note holds a picture as an id. The picture itself is kept here, in this
  // browser's IndexedDB, and on an unlocked device in the store as well, sent
  // with the key like everything else. A picture is never changed once it is
  // filed, so there is nothing to merge: a device sends the ones the store has
  // not had from it, and fetches the ones it does not hold.
  var IMAGE_DB = 'christianity.images';
  var IMAGE_ID = /^[0-9a-f]{32}$/;
  var loose = {};        // pictures this page holds when IndexedDB is out of reach
  var urls = {};         // id -> an address good for this page
  var asked = {};        // id -> the lookup under way
  var opening = null;

  function db() {
    if (!opening) {
      opening = new Promise(function (resolve, reject) {
        var open = window.indexedDB.open(IMAGE_DB, 1);
        open.onupgradeneeded = function () { open.result.createObjectStore('images', { keyPath: 'id' }); };
        open.onsuccess = function () { resolve(open.result); };
        open.onerror = open.onblocked = function () { reject(open.error); };
      });
    }
    return opening;
  }

  function run(mode, work) {
    return db().then(function (base) {
      return new Promise(function (resolve, reject) {
        var tx = base.transaction('images', mode);
        var req = work(tx.objectStore('images'));
        tx.oncomplete = function () { resolve(req && req.result); };
        tx.onerror = tx.onabort = function () { reject(tx.error); };
      });
    });
  }

  // A record is { id, bytes, sent }: the JPEG, and whether the store has it.
  function keep(rec) {
    return run('readwrite', function (s) { return s.put(rec); })
      .catch(function () { loose[rec.id] = rec; });
  }

  function held(id) {
    if (loose[id]) return Promise.resolve(loose[id]);
    return run('readonly', function (s) { return s.get(id); })
      .catch(function () { return null; });
  }

  function unsent() {
    return run('readonly', function (s) { return s.getAll(); })
      .catch(function () { return []; })
      .then(function (all) {
        Object.keys(loose).forEach(function (id) { all.push(loose[id]); });
        return all.filter(function (rec) { return rec && !rec.sent; });
      });
  }

  function address(rec) {
    if (!urls[rec.id]) {
      urls[rec.id] = URL.createObjectURL(new Blob([rec.bytes], { type: 'image/jpeg' }));
    }
    return urls[rec.id];
  }

  function upload(found, rec) {
    return fetch(found.base + '/api/images/' + rec.id, {
      method: 'PUT',
      cache: 'no-store',
      headers: { 'authorization': 'Bearer ' + found.key, 'content-type': 'image/jpeg' },
      body: rec.bytes
    }).then(function (r) {
      if (!r.ok) return;
      rec.sent = true;
      return keep(rec);
    }).catch(function () { /* the next visit tries again */ });
  }

  // Send every picture the store has not had from this device. A locked
  // device sends nothing.
  function sendPictures() {
    return unlocked().then(function (found) {
      if (!found || !found.base || !window.fetch) return;
      return unsent().then(function (list) {
        return list.reduce(function (after, rec) {
          return after.then(function () { return upload(found, rec); });
        }, Promise.resolve());
      });
    }).catch(function () { /* the next visit tries again */ });
  }

  // File a new picture. Resolves to its id and an address for this page.
  function addPicture(blob) {
    return blob.arrayBuffer().then(function (bytes) {
      var rec = { id: toHex(window.crypto.getRandomValues(new Uint8Array(16))), bytes: bytes, sent: false };
      return keep(rec).then(function () {
        sendPictures();
        return { id: rec.id, url: address(rec) };
      });
    });
  }

  function fetchPicture(id) {
    return unlocked().then(function (found) {
      if (!found || !found.base || !window.fetch) return null;
      return fetch(found.base + '/api/images/' + id, {
        cache: 'no-store',
        headers: { 'authorization': 'Bearer ' + found.key }
      }).then(function (r) {
        if (!r.ok) return null;
        return r.arrayBuffer().then(function (bytes) {
          var rec = { id: id, bytes: bytes, sent: true };
          return keep(rec).then(function () { return rec; });
        });
      });
    }).catch(function () { return null; });
  }

  // An address for a picture, from this device or else from the store.
  // Resolves to null when neither has it yet.
  function pictureUrl(id) {
    if (!IMAGE_ID.test(id || '')) return Promise.resolve(null);
    if (urls[id]) return Promise.resolve(urls[id]);
    if (!asked[id]) {
      asked[id] = held(id).then(function (rec) {
        return rec || fetchPicture(id);
      }).then(function (rec) {
        delete asked[id];
        return rec ? address(rec) : null;
      });
    }
    return asked[id];
  }

  sendPictures();
  window.addEventListener('online', sendPictures);

  window.Notes = {
    unlocked: unlocked, unlock: unlock, lock: lock, rekey: rekey, sync: sync,
    images: { add: addPicture, url: pictureUrl, send: sendPictures }
  };
}());
