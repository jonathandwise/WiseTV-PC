// The order of a playlist's favorite channels: drag with the mouse, or pick up and move with the keyboard.
import { useEffect, useRef, useState } from 'preact/hooks';
import { call } from './lib';
import { useKeys } from './keys';
import { CenterMessage, Img } from './components';

const ROW = 50; // height of a row with the space below it (see .fav-row)

/** `channelId`: the favorite to highlight (chosen from its menu in the guide). */
export function ReorderFavoritesScreen({ playlistId, channelId }) {
  const [list, setList] = useState(null);
  const [row, setRow] = useState(0);
  // The channel in hand: { id, before } (before: the order to go back to). With the mouse also { y, shift }.
  const [held, setHeld] = useState(null);
  const box = useRef(null);
  const live = useRef({});
  live.current = { list, row, held };

  useEffect(() => {
    call('favorites.channels', playlistId).then((l) => {
      setList(l);
      setRow(Math.max(0, l.findIndex((c) => c.id === channelId)));
    });
  }, [playlistId]);
  useEffect(() => {
    const el = box.current && box.current.children[row];
    if (el) el.scrollIntoView({ block: 'nearest' });
  }, [row, list]);

  const save = (l) => call('favorites.reorder', l.map((c) => c.id));
  const moved = (l, a, b) => { const n = [...l]; n.splice(b, 0, ...n.splice(a, 1)); return n; };

  useKeys((e) => {
    const { list: l, row: r, held: h } = live.current;
    if (!l || !l.length || (h && h.y !== undefined)) return false;
    const step = { ArrowUp: -1, ArrowDown: 1, PageUp: -8, PageDown: 8 }[e.key];
    if (step) {
      const to = Math.min(l.length - 1, Math.max(0, r + step));
      if (h && to !== r) setList(moved(l, r, to));
      setRow(to);
      return true;
    }
    if ((e.key === 'Enter' || e.key === ' ') && !(document.activeElement && document.activeElement.classList.contains('back-btn'))) {
      if (h) { setHeld(null); if (h.before !== l) save(l); } else if (l.length > 1) setHeld({ id: l[r].id, before: l });
      return true;
    }
    if (e.key === 'Escape' && h) {
      setList(h.before);
      setRow(h.before.findIndex((c) => c.id === h.id));
      setHeld(null);
      return true;
    }
    return false;
  });

  const grab = (e, i) => {
    if (e.button !== 0 || list.length < 2) return;
    e.preventDefault();
    const id = list[i].id;
    setRow(i);
    setHeld({ id, before: list, y: e.clientY, shift: 0 });
    let y = e.clientY; // where the pointer is when the row is exactly in its place
    let at = i;
    let l = list;
    let last = e.clientY;
    const place = () => {
      while (last - y > ROW / 2 && at < l.length - 1) { l = moved(l, at, at + 1); at++; y += ROW; }
      while (last - y < -ROW / 2 && at > 0) { l = moved(l, at, at - 1); at--; y -= ROW; }
      let shift = last - y;
      if (at === 0) shift = Math.max(0, shift);
      if (at === l.length - 1) shift = Math.min(0, shift);
      setList(l);
      setRow(at);
      setHeld((h) => (h ? { ...h, shift } : h));
    };
    const move = (ev) => { last = ev.clientY; place(); };
    // Held near the top or bottom, the list scrolls by itself.
    const timer = setInterval(() => {
      const r = box.current.getBoundingClientRect();
      const by = last < r.top + 30 ? -8 : last > r.bottom - 30 ? 8 : 0;
      const before = box.current.scrollTop;
      if (by) box.current.scrollTop += by;
      const went = box.current.scrollTop - before;
      if (went) { y -= went; place(); }
    }, 16);
    const up = () => {
      clearInterval(timer);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('blur', up);
      setHeld(null);
      if (l !== list) save(l);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('blur', up);
  };

  const inHand = held && list ? list.find((c) => c.id === held.id) : null;
  return (
    <div class="page">
      <div class="page-title">Order of favorites</div>
      <div class={`mt4 mb14 ${inHand && held.y === undefined ? 'accent' : 'muted'}`}>
        {inHand && held.y === undefined ? `Moving ${inHand.name}: ↑ or ↓ to move it, Enter to put it down, Esc to cancel.`
          : 'Drag a channel to move it. With the keyboard: Enter picks a channel up, ↑ and ↓ move it, Enter puts it down.'}
      </div>
      {!list ? null : !list.length ? <CenterMessage title="No favorite channels yet" subtitle="In the TV guide, right-click a channel and choose Add to favorites." /> : (
        <div class={`list fav-list ${held && held.y !== undefined ? 'dragging' : ''}`} ref={box}>
          {list.map((c, i) => {
            const mine = held && held.id === c.id;
            return (
              <div key={c.id} class={`fav-row ${i === row ? 'here' : ''} ${mine ? 'held' : ''}`} onPointerDown={(e) => grab(e, i)}
                style={mine && held.shift ? { transform: `translateY(${held.shift}px)` } : null}>
                <span class="fav-num">{i + 1}</span>
                <span class="fav-logo"><Img src={c.logo} fit="contain" /></span>
                <span class="grow ell">{c.name}</span>
                <span class="small dim">{c.groupName}</span>
                <span class="fav-grip">⋮⋮</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
