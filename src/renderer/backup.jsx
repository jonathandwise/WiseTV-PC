// Back up and restore: a file with playlists, favorites, series rules and settings.
import { useState } from 'preact/hooks';
import { call, win, Fmt } from './lib';
import { useStore, setState, nav, setActivePlaylist } from './store';
import { Btn, Dialog, DialogTitle, TextInput, SectionHeader } from './components';

export function BackupScreen() {
  const [password, setPassword] = useState('');
  const [saved, setSaved] = useState(null); // { ok, text }
  const [problem, setProblem] = useState(null);
  const [backup, setBackup] = useState(null); // what's in the chosen file (never its logins)
  const [busy, setBusy] = useState(null);
  const [result, setResult] = useState(null);
  const sync = useStore((s) => s.sync);

  const save = async () => {
    setSaved(null);
    const d = new Date();
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const path = await win('chooseBackupToSave', `WiseTV-backup-${day}.json`);
    if (!path) return;
    try {
      await call('backup.save', path, password);
      setSaved({ ok: true, text: `Backup saved ${password.trim() ? 'with your logins locked in it' : 'without your logins'}: ${path}` });
    } catch (e) {
      setSaved({ ok: false, text: `The backup couldn't be saved: ${e.message}` });
    }
  };
  const choose = async () => {
    setProblem(null);
    const path = await win('chooseBackupToOpen');
    if (!path) return;
    try { setBackup(await call('backup.open', path)); } catch (e) { setProblem(e.message); }
  };
  const restore = async (typed) => {
    setBackup(null);
    setBusy('Restoring…');
    try {
      const r = await call('backup.restore', typed);
      setState({ favoriteChanges: {} });
      setResult(r);
    } catch (e) {
      setResult({ ok: false, summary: "The backup couldn't be restored.", notes: [e.message], watch: null });
    } finally {
      setBusy(null);
    }
  };
  const close = async () => {
    const r = result;
    setResult(null);
    if (!r.watch) return;
    await setActivePlaylist(r.watch);
    setState({ playlistId: r.watch });
    nav.resetTo({ name: 'main', section: 'guide' });
  };

  return (
    <div class="page scroll-y">
      <div class="page-title">Back up and restore</div>
      <div class="form mt14">
        <SectionHeader>Save a backup</SectionHeader>
        <div class="muted">Saves your playlists, favorites, hidden groups, series rules and settings in a file. Recordings and your Plex sign-in aren't included. It also works in WiseTV on a Fire TV or phone.</div>
        <TextInput label="Backup password (optional)" value={password} onInput={setPassword} onEnter={save}
          hint="With a password, your playlist logins are saved too, locked with it. Without one they're left out, and you type them again when you restore. WiseTV can't recover a forgotten backup password." />
        <div><Btn primary autoFocus onClick={save}>Save a backup</Btn></div>
        {saved ? <div class={saved.ok ? 'good' : 'warn'}>{saved.text}</div> : null}
        <SectionHeader>Restore a backup</SectionHeader>
        <div class="muted">From this PC, or from WiseTV on a Fire TV or phone. Favorites and hidden groups of the playlists in the backup are replaced by the saved ones. Everything else stays.</div>
        <div><Btn primary onClick={choose}>Choose a backup file…</Btn></div>
        {problem ? <div class="warn">{problem}</div> : null}
      </div>
      <div style={{ height: 40 }} />
      {backup && backup.locked ? <UnlockDialog b={backup} onOpened={setBackup} onDismiss={() => setBackup(null)} /> : null}
      {backup && !backup.locked ? <RestoreDialog b={backup} onRestore={restore} onDismiss={() => setBackup(null)} /> : null}
      {busy ? (
        <Dialog onDismiss={() => {}}>
          <DialogTitle title={sync.status || busy} subtitle="Large playlists can take a minute." />
        </Dialog>
      ) : null}
      {result ? (
        <Dialog onDismiss={close}>
          <DialogTitle title={result.ok ? 'Backup restored' : 'Nothing was restored'} />
          <div>{result.summary}</div>
          {result.notes.map((n) => <div class="small muted" key={n}>{n}</div>)}
          {result.ok ? <div class="small muted">The TV guide loads in the background.</div> : null}
          <div class="mt6"><Btn primary autoFocus onClick={close}>{result.watch ? 'Go to the TV guide' : 'Close'}</Btn></div>
        </Dialog>
      ) : null}
    </div>
  );
}

const from = (b) => `From ${b.device}, ${Fmt.date(b.created)}: ${b.contents}.`;

function UnlockDialog({ b, onOpened, onDismiss }) {
  const [password, setPassword] = useState('');
  const [problem, setProblem] = useState(null);
  const unlock = async (p) => {
    try { onOpened(await call('backup.unlock', p)); } catch (e) { setProblem(e.message); }
  };
  return (
    <Dialog onDismiss={onDismiss}>
      <DialogTitle title="Backup password" subtitle={from(b)} />
      <TextInput label="Password" value={password} autoFocus onInput={(v) => { setPassword(v); setProblem(null); }} onEnter={() => unlock(password)} />
      {problem ? <div class="warn">{problem}</div> : null}
      <div class="row gap10 mt6">
        <Btn primary disabled={!password.trim()} onClick={() => unlock(password)}>Continue</Btn>
        <Btn onClick={() => unlock(null)}>I don't have it: skip the logins</Btn>
        <Btn onClick={onDismiss}>Cancel</Btn>
      </div>
    </Dialog>
  );
}

function RestoreDialog({ b, onRestore, onDismiss }) {
  const [typed, setTyped] = useState({});
  const set = (i, k) => (v) => setTyped((t) => ({ ...t, [i]: { ...t[i], [k]: v.trim() } }));
  const go = () => onRestore(Object.fromEntries(Object.entries(typed).filter(([, t]) => t.username || t.url)));
  return (
    <Dialog onDismiss={onDismiss}>
      <DialogTitle title="Restore this backup?" subtitle={from(b)} />
      {b.needLogin.length ? <div>It came without some logins. Type them here, or leave one empty to skip that playlist.</div> : null}
      {b.needLogin.map((p, n) => (p.type === 'xtream' ? (
        <>
          <TextInput key={`u${p.index}`} label={`${p.name}: username`} autoFocus={n === 0} value={(typed[p.index] || {}).username || ''} onInput={set(p.index, 'username')} />
          <TextInput key={`p${p.index}`} label={`${p.name}: password`} secret value={(typed[p.index] || {}).password || ''} onInput={set(p.index, 'password')} />
        </>
      ) : <TextInput key={`l${p.index}`} label={`${p.name}: M3U link`} autoFocus={n === 0} value={(typed[p.index] || {}).url || ''} onInput={set(p.index, 'url')} />))}
      <div class="row gap10 mt6">
        <Btn primary autoFocus={!b.needLogin.length} onClick={go}>Restore</Btn>
        <Btn onClick={onDismiss}>Cancel</Btn>
      </div>
    </Dialog>
  );
}
