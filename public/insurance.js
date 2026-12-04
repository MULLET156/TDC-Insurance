'use strict';
// Insurance pages in the browser. No inline scripts (CONTRACT §6).
// - Read a card or document: the photo is shrunk here, shown only on this screen,
//   and sent once to the module (which passes it to Claude and forgets it).
//   Nothing is saved in the browser either: no localStorage, no cache.
// - Print: the patient sheet prints from this screen; it's never stored.
(function () {
  const $ = (s, el = document) => el.querySelector(s);

  // Buttons that ask first (Discard).
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-confirm]');
    if (b && !window.confirm(b.getAttribute('data-confirm'))) e.preventDefault();
    if (e.target.closest('[data-print]')) window.print();
  });

  // The practice's name on the patient sheet (Dashboard → Settings → Office).
  const practice = $('[data-practice-name]');
  if (practice) {
    fetch('/api/nav', { credentials: 'same-origin' }).then((r) => (r.ok ? r.json() : null)).then((nav) => {
      if (nav && nav.practice) practice.textContent = nav.practice;
    }).catch(() => {});
    const logo = $('.ins-sheet-logo');
    if (logo) logo.addEventListener('error', () => { logo.hidden = true; });
  }

  // Search: show that it's working (the gateway can be slow on a busy day).
  document.querySelectorAll('form[data-busy-text]').forEach((f) => f.addEventListener('submit', () => {
    const b = f.querySelector('button[type=submit]');
    if (b) { b.textContent = f.dataset.busyText; b.disabled = true; }
    f.setAttribute('aria-busy', 'true');
  }));

  // ------------------------------------------------------------ read a card / document
  const wrap = $('.ins-read');
  if (!wrap) return;
  const form = $('#ins-read-form', wrap);
  const status = $('.ins-status', wrap);
  const preview = $('.ins-preview', wrap);
  const pane = $('.ins-checkpane', wrap);
  let objectUrl = null;

  const say = (t) => { status.textContent = t; };

  function fileToBase64(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).split(',')[1] || '');
      r.onerror = () => reject(new Error('That file could not be read.'));
      r.readAsDataURL(blob);
    });
  }

  // Photos from phones are big: shrink to 2000px on the long side, JPEG.
  async function shrink(file) {
    if (!/^image\/(jpeg|png|webp)$/.test(file.type) || file.size < 1.5 * 1024 * 1024) return file;
    try {
      const bmp = await createImageBitmap(file);
      const scale = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
      const c = document.createElement('canvas');
      c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
      const out = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.88));
      return out || file;
    } catch { return file; }
  }

  form.querySelector('input[type=file]').addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    const nameEl = $('.ins-file-name', form);
    if (nameEl) nameEl.textContent = f ? f.name : 'No file chosen';
    if (objectUrl) { URL.revokeObjectURL(objectUrl); objectUrl = null; }
    if (f && f.type.startsWith('image/')) {
      objectUrl = URL.createObjectURL(f);
      $('img', preview).src = objectUrl;
      preview.hidden = false;
    } else preview.hidden = true;
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = form.querySelector('button[type=submit]');
    const file = form.querySelector('input[type=file]').files[0];
    const text = form.querySelector('textarea') ? form.querySelector('textarea').value.trim() : '';
    const plan = form.querySelector('select[name=planNum]');
    if (!file && !text) { say('Add a photo or file first.'); return; }
    btn.disabled = true;
    say('Reading…');
    const slow = setTimeout(() => say('Still reading… a long booklet takes a little longer.'), 12000);
    try {
      const payload = { kind: wrap.dataset.kind, planNum: plan ? plan.value : undefined };
      if (file) {
        const f = await shrink(file);
        payload.mediaType = f.type || file.type;
        payload.base64 = await fileToBase64(f);
      } else payload.text = text;
      const res = await fetch(wrap.dataset.read, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      let data = {};
      try { data = await res.json(); } catch { /* not JSON */ }
      if (!res.ok) throw new Error(data.error || (res.status === 413 ? 'That file is too big.' : `Couldn't read it (${res.status}).`));
      // Show the check form beside the photo (the photo stays only on this screen).
      history.replaceState(null, '', data.url);
      pane.innerHTML = data.html;
      wrap.classList.add('ins-checking');
      if (file && !file.type.startsWith('image/')) preview.hidden = true;
      if (!preview.hidden) wrap.classList.add('ins-with-photo');
      const first = pane.querySelector('input:not([type=hidden]), select');
      if (first) first.focus();
    } catch (err) {
      say(err.message);
      btn.disabled = false;
    } finally {
      clearTimeout(slow);
    }
  });
})();
