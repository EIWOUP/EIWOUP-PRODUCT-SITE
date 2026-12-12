'use strict';
/* ════════════════════════════════════════════════════════════════════
   The download popup (download.html).

   Pressing "Download" does not start the installer straight away. A
   popup opens first, the way the Features gallery opens: the page fades
   back behind a blur, and the two Windows screenshots assemble out of
   their own pixels in a circle spreading from the button you pressed
   (js/dust.js). It shows the two clicks Windows asks for (More info →
   Run anyway), and only its own Download button starts the installer
   (the same /api/account?download link, so sign-in and the verified-
   Gmail check work as before). Esc, ×, "Not now" or a click on the
   blurred page closes it: the pictures dissolve from where you clicked.

   The steps are a copy of the #windows-warning section on the page, so
   the words and pictures live in one place.
   ════════════════════════════════════════════════════════════════════ */
import { createDust } from '/js/dust.js';

const REDUCED = matchMedia('(prefers-reduced-motion: reduce)').matches;
const btn = document.getElementById('dl');
const steps = document.querySelector('#windows-warning .ww');
if (btn && steps) {
  const root = document.documentElement;
  const box = document.createElement('div');
  box.className = 'dg';
  box.hidden = true;
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', 'true');
  box.setAttribute('aria-labelledby', 'dg-h');
  box.innerHTML = `
    <div class="dg-veil"></div>
    <div class="dg-scroll">
      <div class="dg-card">
        <button type="button" class="dg-x" aria-label="Close"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg></button>
        <div class="dg-kick">Before you download &middot; please read</div>
        <h2 class="dg-h" id="dg-h">Windows will show a warning box. <em>Two clicks and you are in.</em></h2>
        <p class="dg-lede">After you open the installer, Windows shows this box for new apps it has not seen many times yet.
          It does not mean EIMC can't run on your PC. Do not press <b>Don&rsquo;t run</b>. Do this:</p>
        <div class="dg-steps"></div>
        <div class="dg-foot">
          <a class="btn btn-lg btn-gold dg-go" href="#">Download</a>
          <button type="button" class="btn btn-lg dg-no">Not now</button>
        </div>
        <p class="dg-small">The file name starts with <b>EIMC-Setup</b>. On some PCs the box is another colour, but the buttons are the same.</p>
      </div>
    </div>
    <canvas class="dg-dust" aria-hidden="true"></canvas>`;
  const copy = steps.cloneNode(true);
  // the arrowheads are found by id: give the copy its own ids
  copy.querySelectorAll('marker[id]').forEach(m => {
    const id = m.id, nid = `dg-${id}`;
    m.id = nid;
    copy.querySelectorAll(`[marker-end="url(#${id})"]`).forEach(p => p.setAttribute('marker-end', `url(#${nid})`));
  });
  // the page's scroll-reveal (js/site.js) must not hide the copy
  [copy, ...copy.querySelectorAll('.rv')].forEach(n => n.classList.remove('rv', 'in', 'on'));
  copy.querySelectorAll('img').forEach(i => { i.removeAttribute('loading'); i.decoding = 'async'; });
  box.querySelector('.dg-steps').appendChild(copy);
  document.body.appendChild(box);

  const go = box.querySelector('.dg-go');
  const scroller = box.querySelector('.dg-scroll');
  const shots = [...box.querySelectorAll('.ww-shot')];
  const dust = createDust(box.querySelector('.dg-dust'));
  let state = 'closed', lastFocus = null;

  // decode the two pictures for the dust before anyone presses the button
  const warm = () => shots.forEach(s => dust.warm(s.querySelector('img')));
  const idle = window.requestIdleCallback || (f => setTimeout(f, 700));
  if (document.readyState === 'complete') idle(warm); else addEventListener('load', () => idle(warm), { once: true });
  btn.addEventListener('pointerenter', warm, { once: true });

  const lock = on => root.classList.toggle('dg-lock', on);
  const centre = el => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; };

  async function open(pt) {
    if (state !== 'closed') return;
    state = 'open';
    lastFocus = document.activeElement;
    go.href = btn.href;
    go.textContent = btn.textContent.trim() || 'Download';
    lock(true);
    box.hidden = false;
    scroller.scrollTop = 0;
    shots.forEach(s => s.classList.remove('lit'));
    requestAnimationFrame(() => box.classList.add('on'));
    go.focus({ preventScroll: true });
    if (REDUCED) { shots.forEach(s => s.classList.add('lit')); return; }
    await Promise.all(shots.map(s => dust.warm(s.querySelector('img'))));
    if (state !== 'open') return;
    shots.forEach((s, k) => {
      dust.run(s, s.querySelector('img'), { mode: 'in', ox: pt.x, oy: pt.y, ms: 1250, delay: 140 + k * 160 })
        .then(ok => { if (ok) s.classList.add('lit'); });
    });
  }
  function close(pt, after) {
    if (state !== 'open') return;
    state = 'closing';
    box.classList.remove('on');
    const done = () => {
      box.hidden = true;
      shots.forEach(s => { dust.settle(s); s.classList.remove('lit'); });
      lock(false);
      state = 'closed';
      lastFocus?.focus?.({ preventScroll: true });
      after?.();
    };
    if (REDUCED) return setTimeout(done, 200);
    shots.forEach(s => { dust.stop(s); s.classList.remove('lit'); });
    Promise.all(shots.map(s => dust.run(s, s.querySelector('img'), { mode: 'out', ox: pt?.x, oy: pt?.y, ms: 950 }))).then(done);
  }

  btn.addEventListener('click', e => {
    if (btn.classList.contains('is-off') || btn.getAttribute('aria-disabled') === 'true') return;
    e.preventDefault();
    open(e.detail ? { x: e.clientX, y: e.clientY } : centre(btn));
  }, true);

  const ptOf = (e, el) => e.detail ? { x: e.clientX, y: e.clientY } : centre(el);
  box.querySelector('.dg-x').addEventListener('click', e => close(ptOf(e, e.currentTarget)));
  box.querySelector('.dg-no').addEventListener('click', e => close(ptOf(e, e.currentTarget)));
  // a click on the blurred page around the card closes it
  scroller.addEventListener('click', e => { if (!e.target.closest('.dg-card')) close({ x: e.clientX, y: e.clientY }); });
  // the real download: let the link do its work, and fold the popup away behind it
  go.addEventListener('click', e => {
    const pt = ptOf(e, go);
    setTimeout(() => close(pt), 400);
  });
  addEventListener('keydown', e => {
    if (state !== 'open') return;
    if (e.key === 'Escape') close();
    else if (e.key === 'Tab') {
      const f = [...box.querySelectorAll('.dg-card a[href], .dg-card button')];
      const k = f.indexOf(document.activeElement);
      e.preventDefault();
      f[(k + (e.shiftKey ? -1 : 1) + f.length) % f.length].focus();
    }
  });
}
