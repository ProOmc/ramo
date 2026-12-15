import { useCallback, useEffect, useState } from 'react';
import { readableError } from '../lib/local-errors';

// Settings → Connections: Discord, Email and Phone (Tailscale) setup.
// Everything is configured here in plain language — no file editing and no
// terminal. Secret fields are write-only (they show the saved masked hint),
// saves keep the previously saved secret when the field is left blank, and
// nothing happens until Save / Test / Start is pressed.
interface ServerCfg { host: string; port: number; secure: boolean }
interface IntegrationsStatus {
  discord: DiscordLiveStatus & { configured: boolean; hasToken: boolean; tokenMasked: string | null; tokenUnavailable?: boolean; appId: string; allowlist: string[] };
  email: { configured: boolean; account: string; hasPassword: boolean; passwordMasked: string | null; passwordUnavailable?: boolean; imap: ServerCfg; smtp: ServerCfg };
  webPhone: { port: number; hasToken: boolean; tokenMasked: string | null; tokenUnavailable?: boolean };
}
interface TailscaleStatus { installed: boolean; online: boolean; state?: string; dnsName?: string; ips?: string[]; address?: string | null }
interface DiscordLiveStatus { gateway?: boolean; configured?: boolean; enabled?: boolean; starting?: boolean; running?: boolean; connected?: boolean; problem?: string | null }
interface IntegrationsBridge {
  status: () => Promise<IntegrationsStatus>;
  save: (patch: Record<string, unknown>) => Promise<IntegrationsStatus>;
  testDiscord: () => Promise<{ ok: boolean; botName?: string; botId?: string }>;
  testEmail: () => Promise<{ ok: boolean; account?: string; imapHost?: string; smtpHost?: string }>;
  tailscale: () => Promise<TailscaleStatus>;
  open: (url: string) => Promise<unknown>;
}
interface DesktopBridge {
  integrations?: IntegrationsBridge;
  discord?: { status?: () => Promise<unknown>; start?: () => Promise<unknown>; stop?: () => Promise<unknown> };
  work?: { request?: (method: string, params?: Record<string, unknown>) => Promise<any> };
}

const EMAIL_PRESETS: Record<string, { label: string; imap: ServerCfg; smtp: ServerCfg }> = {
  gmail: { label: 'Gmail', imap: { host: 'imap.gmail.com', port: 993, secure: true }, smtp: { host: 'smtp.gmail.com', port: 587, secure: false } },
  outlook: { label: 'Outlook / Microsoft 365', imap: { host: 'outlook.office365.com', port: 993, secure: true }, smtp: { host: 'smtp-mail.outlook.com', port: 587, secure: false } },
  icloud: { label: 'iCloud Mail', imap: { host: 'imap.mail.me.com', port: 993, secure: true }, smtp: { host: 'smtp.mail.me.com', port: 587, secure: false } },
  yahoo: { label: 'Yahoo Mail', imap: { host: 'imap.mail.yahoo.com', port: 993, secure: true }, smtp: { host: 'smtp.mail.yahoo.com', port: 465, secure: true } },
  custom: { label: 'Custom server (enter below)', imap: { host: '', port: 993, secure: true }, smtp: { host: '', port: 587, secure: false } },
};

const bridge = (): DesktopBridge | undefined => (window as unknown as { ramoDesktop?: DesktopBridge }).ramoDesktop;
const errorText = readableError;

async function copyText(text: string, label: string, setNote: (value: string) => void) {
  try {
    await navigator.clipboard.writeText(text);
    setNote(`${label} copied.`);
  } catch {
    setNote(`${label} (copy failed — select the text above): ${text}`);
  }
}

export function ConnectionsSettings({ only }: { only?: 'discord' } = {}) {
  const [status, setStatus] = useState<IntegrationsStatus | null>(null);
  const [tailscale, setTailscale] = useState<TailscaleStatus | null>(null);
  const [discordLive, setDiscordLive] = useState<DiscordLiveStatus | null>(null);
  const [phoneAddress, setPhoneAddress] = useState('');
  const [busy, setBusy] = useState('');
  const [phoneNote, setPhoneNote] = useState('');
  const [discordNote, setDiscordNote] = useState('');
  const [emailNote, setEmailNote] = useState('');

  const [dToken, setDToken] = useState('');
  const [dAppId, setDAppId] = useState('');
  const [dAllowlist, setDAllowlist] = useState('');

  const [eAccount, setEAccount] = useState('');
  const [ePassword, setEPassword] = useState('');
  const [ePreset, setEPreset] = useState('gmail');
  const [imapHost, setImapHost] = useState('imap.gmail.com');
  const [imapPort, setImapPort] = useState('993');
  const [imapSecure, setImapSecure] = useState(true);
  const [smtpHost, setSmtpHost] = useState('smtp.gmail.com');
  const [smtpPort, setSmtpPort] = useState('587');
  const [smtpSecure, setSmtpSecure] = useState(false);

  const [phonePort, setPhonePort] = useState('8787');
  const [phoneToken, setPhoneToken] = useState('');

  const copy = copyText;

  const applyStatus = useCallback((next: IntegrationsStatus, scope?: 'discord' | 'email' | 'phone') => {
    setStatus(next);
    if (!scope || scope === 'discord') {
      setDAppId(next.discord.appId || '');
      setDAllowlist((next.discord.allowlist || []).join('\n'));
    }
    if (!scope || scope === 'email') {
      setEAccount(next.email.account || '');
      setImapHost(next.email.imap.host);
      setImapPort(String(next.email.imap.port));
      setImapSecure(next.email.imap.secure);
      setSmtpHost(next.email.smtp.host);
      setSmtpPort(String(next.email.smtp.port));
      setSmtpSecure(next.email.smtp.secure);
      const sameServer = (a: ServerCfg, b: ServerCfg) => a.host === b.host && a.port === b.port && a.secure === b.secure;
      const preset = Object.entries(EMAIL_PRESETS).find(([, value]) =>
        sameServer(value.imap, next.email.imap) && sameServer(value.smtp, next.email.smtp));
      setEPreset(preset?.[0] || 'custom');
    }
    if (!scope || scope === 'phone') setPhonePort(String(next.webPhone.port));
  }, []);

  const loadAll = useCallback(async (scope?: 'discord' | 'email' | 'phone') => {
    const api = bridge();
    const tasks: Promise<unknown>[] = [];
    if (api?.integrations) {
      tasks.push(api.integrations.status().then((next) => applyStatus(next, scope)).catch(() => undefined));
      tasks.push(api.integrations.tailscale().then(setTailscale).catch(() => undefined));
    }
    if (api?.discord?.status) tasks.push(api.discord.status().then((value) => setDiscordLive(value as DiscordLiveStatus)).catch(() => undefined));
    if (api?.work?.request) {
      tasks.push(api.work.request('health').then((value: any) => {
        const phone = value?.phone;
        setPhoneAddress(phone?.running && phone?.address ? `http://${phone.address}:${phone.port}` : '');
      }).catch(() => undefined));
    }
    await Promise.allSettled(tasks);
  }, [applyStatus]);

  useEffect(() => { void loadAll(); }, [loadAll]);

  const run = async (key: string, action: () => Promise<void>) => {
    setBusy(key);
    try { await action(); }
    catch (error) {
      const text = errorText(error);
      if (key.startsWith('discord')) setDiscordNote(text);
      else if (key.startsWith('email')) setEmailNote(text);
      else setPhoneNote(text);
    } finally { setBusy(''); }
  };

  const open = (url: string, setNote = setPhoneNote) => { void bridge()?.integrations?.open(url).catch((error) => setNote(errorText(error))); };
  const normalizedAllowlist = dAllowlist.split(/[\n,;]+/).map((value) => value.trim()).filter(Boolean);
  const discordDirty = !!dToken.trim() || !!status && (dAppId.trim() !== status.discord.appId || normalizedAllowlist.join(',') !== status.discord.allowlist.join(','));
  const emailDirty = !!ePassword.trim() || !!status && (
    eAccount.trim() !== status.email.account ||
    imapHost.trim() !== status.email.imap.host || Number(imapPort) !== status.email.imap.port || imapSecure !== status.email.imap.secure ||
    smtpHost.trim() !== status.email.smtp.host || Number(smtpPort) !== status.email.smtp.port || smtpSecure !== status.email.smtp.secure
  );

  const saveDiscord = () => void run('discord-save', async () => {
    const api = bridge()?.integrations;
    if (!api) throw new Error('Connections are only available in the desktop app.');
    const patch: Record<string, unknown> = {
      appId: dAppId,
      allowlist: normalizedAllowlist,
    };
    if (dToken.trim()) patch.token = dToken.trim();
    const saved = await api.save({ discord: patch });
    applyStatus(saved, 'discord');
    setDiscordLive(saved.discord);
    setDToken('');
    setDiscordNote(saved.discord.running ? 'Discord settings saved and applied.' : 'Discord settings saved. Test the token, then choose Start bot when ready.');
  });

  const clearDiscordToken = () => void run('discord-clear', async () => {
    const api = bridge()?.integrations;
    if (!api) throw new Error('Connections are only available in the desktop app.');
    const saved = await api.save({ discord: { clearToken: true } });
    applyStatus(saved, 'discord');
    setDiscordLive(saved.discord);
    setDToken('');
    setDiscordNote('Saved Discord token removed. The bot stays off until you choose Start bot.');
  });

  const testDiscord = () => void run('discord-test', async () => {
    const api = bridge()?.integrations;
    if (!api) throw new Error('Connections are only available in the desktop app.');
    const result = await api.testDiscord();
    setDiscordNote(`Token verified for ${result.botName || 'your bot'}.`);
  });

  const toggleDiscord = (start: boolean) => void run(start ? 'discord-start' : 'discord-stop', async () => {
    const api = bridge();
    const result = await (start ? api?.discord?.start?.() : api?.discord?.stop?.()) as DiscordLiveStatus | undefined;
    if (!result) throw new Error('Could not confirm Discord status. Refresh status and try again.');
    setDiscordLive(result);
    setDiscordNote(result.problem ? `Discord: ${String(result.problem).replace(/-/g, ' ')}.`
      : start && !result.running ? 'Discord did not start. Check the token and allowed users.'
      : result.running ? 'Discord bot started.' : 'Discord bot stopped.');
    await loadAll('discord');
  });

  const inviteUrl = (): string => {
    const appId = (dAppId || status?.discord.appId || '').trim();
    if (!/^\d+$/.test(appId)) return '';
    // View Channel + Send Messages + Embed Links + Attach Files + Read Message History
    return `https://discord.com/oauth2/authorize?client_id=${appId}&scope=bot%20applications.commands&permissions=117760`;
  };

  const saveEmail = () => void run('email-save', async () => {
    const api = bridge()?.integrations;
    if (!api) throw new Error('Connections are only available in the desktop app.');
    if (status?.email.hasPassword && eAccount.trim().toLowerCase() !== status.email.account.toLowerCase() && !ePassword.trim()) {
      throw new Error('Changing the email address requires an app password for the new account.');
    }
    const patch: Record<string, unknown> = {
      account: eAccount,
      imap: { host: imapHost, port: Number(imapPort), secure: imapSecure },
      smtp: { host: smtpHost, port: Number(smtpPort), secure: smtpSecure },
    };
    if (ePassword.trim()) patch.appPassword = ePassword.trim();
    applyStatus(await api.save({ email: patch }), 'email');
    setEPassword('');
    setEmailNote('Email settings saved. Use Test connection to check the sign-in.');
  });

  const clearEmailPassword = () => void run('email-clear', async () => {
    const api = bridge()?.integrations;
    if (!api) throw new Error('Connections are only available in the desktop app.');
    applyStatus(await api.save({ email: { clearPassword: true } }), 'email');
    setEmailNote('Saved email password removed. Enter a new one above and choose Save to use email again.');
  });

  const testEmail = () => void run('email-test', async () => {
    const api = bridge()?.integrations;
    if (!api) throw new Error('Connections are only available in the desktop app.');
    const result = await api.testEmail();
    setEmailNote(`Signed in to ${result.imapHost} and ${result.smtpHost} as ${result.account}. Email is ready.`);
  });

  const pickPreset = (id: string) => {
    setEPreset(id);
    const preset = EMAIL_PRESETS[id];
    if (!preset) return;
    if (preset.imap.host) { setImapHost(preset.imap.host); setImapPort(String(preset.imap.port)); setImapSecure(preset.imap.secure); }
    if (preset.smtp.host) { setSmtpHost(preset.smtp.host); setSmtpPort(String(preset.smtp.port)); setSmtpSecure(preset.smtp.secure); }
  };

  const savePhone = () => void run('phone-save', async () => {
    const api = bridge()?.integrations;
    if (!api) throw new Error('Connections are only available in the desktop app.');
    const patch: Record<string, unknown> = { port: Number(phonePort) };
    if (phoneToken.trim()) patch.token = phoneToken.trim();
    applyStatus(await api.save({ webPhone: patch }), 'phone');
    setPhoneToken('');
    setPhoneNote('Phone settings saved. If you changed the port, turn phone access off and back on.');
  });

  const clearPhoneToken = () => void run('phone-clear', async () => {
    const api = bridge()?.integrations;
    if (!api) throw new Error('Connections are only available in the desktop app.');
    applyStatus(await api.save({ webPhone: { clearToken: true } }), 'phone');
    setPhoneToken('');
    setPhoneNote('Saved access code removed. Tailscale access is still required.');
  });

  const generatePhoneToken = () => {
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    setPhoneToken(Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(''));
    setPhoneNote('New access code generated. Copy it into your password manager before saving; Ramo won’t show it after you save.');
  };
  const copyPhoneCode = async () => {
    try { await navigator.clipboard.writeText(phoneToken); setPhoneNote('Access code copied. Save it somewhere private before choosing Save phone settings.'); }
    catch { setPhoneNote('Couldn’t copy the code. Enter a strong code from your password manager instead.'); }
  };

  const togglePhone = (enabled: boolean) => void run(enabled ? 'phone-on' : 'phone-off', async () => {
    const request = bridge()?.work?.request;
    if (!request) throw new Error('Phone access can only be started from the desktop app.');
    const result = await request('webGateway', { enabled });
    setPhoneAddress(result?.address ? `http://${result.address}:${result.port}` : '');
    setPhoneNote(result?.address ? 'Phone access is on.' : 'Phone access is off.');
    await loadAll('phone');
  });

  const phoneUrl = phoneAddress;
  const botActive = discordLive?.running || discordLive?.starting || busy === 'discord-start';
  const botConfigured = discordLive?.configured ?? status?.discord.configured;
  const botEnabled = discordLive?.enabled ?? status?.discord.enabled;

  return <div className="oc-connections">
    {only !== 'discord' && <section className="oc-connections-card" aria-label="Phone access through Tailscale">
      <h3>Phone access (Tailscale)</h3>
      <p className="oc-page-note">Use Ramo from your phone through your private Tailscale network. Ramo never listens on your home Wi-Fi or the public internet — only on this computer’s Tailscale address.</p>
      <div className="oc-settings-row">
        <span className="oc-settings-row-label">Tailscale on this computer</span>
        <span className="oc-settings-row-control"><span className="oc-settings-row-value">{tailscale === null ? 'Checking…' : !tailscale.installed ? 'Not installed yet' : tailscale.online ? `Signed in${tailscale.address ? ` · ${tailscale.address}` : ''}` : 'Installed, but not signed in / offline'}</span>
          <button type="button" className="oc-shell-button-quiet" disabled={busy === 'phone-ts'} onClick={() => void run('phone-ts', () => loadAll('phone'))}>Refresh</button></span>
      </div>
      <div className="oc-settings-row">
        <span className="oc-settings-row-label">Phone access in Ramo</span>
        <span className="oc-settings-row-control"><span className="oc-settings-row-value">{phoneAddress ? `On · ${phoneAddress}` : 'Off'}</span>
          {phoneAddress
            ? <button type="button" className="oc-shell-button" disabled={busy === 'phone-off'} onClick={() => togglePhone(false)}>Turn off</button>
            : <button type="button" className="oc-shell-button" disabled={busy === 'phone-on'} onClick={() => togglePhone(true)}>Turn on</button>}</span>
      </div>
      {phoneUrl ? <div className="oc-settings-row">
        <span className="oc-settings-row-label">Address to open on your phone</span>
        <span className="oc-settings-row-control"><code className="oc-connections-url">{phoneUrl}</code>
          <button type="button" className="oc-shell-button-quiet" onClick={() => void copy(phoneUrl, 'Phone address', setPhoneNote)}>Copy</button></span>
      </div> : null}
      <div className="oc-connections-grid">
        <label className="oc-page-field">Port (default 8787)<input inputMode="numeric" aria-label="Phone access port" value={phonePort} onChange={(event) => setPhonePort(event.target.value)} /></label>
        <label className="oc-page-field">Access code (optional)<input type="password" autoComplete="new-password" spellCheck={false} aria-label="Phone access code" placeholder={status?.webPhone.tokenUnavailable ? 'Saved code could not be opened — replace it' : status?.webPhone.hasToken ? `Saved · ${status.webPhone.tokenMasked}` : 'No access code'} value={phoneToken} onChange={(event) => setPhoneToken(event.target.value)} /></label>
      </div>
      <div className="oc-connections-actions">
        <button type="button" className="oc-shell-button" disabled={busy === 'phone-save'} onClick={savePhone}>Save phone settings</button>
        <button type="button" className="oc-shell-button-quiet" onClick={generatePhoneToken}>Generate access code</button>
        {phoneToken && <button type="button" className="oc-shell-button-quiet" onClick={() => void copyPhoneCode()}>Copy unsaved access code</button>}
        <button type="button" className="oc-shell-button-quiet" disabled={!status?.webPhone.hasToken || busy === 'phone-clear'} onClick={clearPhoneToken}>Remove access code</button>
        {!tailscale?.installed && <button type="button" className="oc-shell-button-quiet" onClick={() => open('https://tailscale.com/download/windows')}>Download Tailscale</button>}
      </div>
      <details className="oc-connections-guide">
        <summary>Step-by-step: phone setup (no terminal needed)</summary>
        <ol>
          <li>{tailscale?.installed
            ? 'Open Tailscale on this computer and make sure you’re signed in.'
            : 'Install Tailscale on this computer and sign in when it opens.'}</li>
          <li>Install Tailscale on your phone (App Store / Google Play) and sign in with the <strong>same</strong> account.</li>
          <li>Choose <strong>Refresh</strong> if this computer isn’t shown as signed in yet. Once it says “Signed in”, choose <strong>Turn on</strong> phone access.</li>
          <li>Copy the phone address and open it in your phone’s browser. If you saved an access code, enter it on the phone when asked. Keep the address and code separate.</li>
          <li>Keep Ramo running on this computer while you use it from the phone. Turn phone access off any time above.</li>
        </ol>
      </details>
      {phoneNote ? <p className="oc-page-note" role="status">{phoneNote}</p> : null}
    </section>}

    <section className="oc-connections-card" aria-label="Discord bot">
      <h3>Discord bot</h3>
      <p className="oc-page-note">Chat with Ramo in a Discord direct message or by mentioning the bot in a server. Ramo responds only to the Discord users you allow below.</p>
      <div className="oc-settings-row">
        <span className="oc-settings-row-label">Status</span>
        <span className="oc-settings-row-control"><span className="oc-settings-row-value">{discordLive?.connected ? 'Connected' : botActive ? 'Connecting…' : status === null ? 'Checking…' : botEnabled ? 'Offline · start on launch is on' : !botConfigured ? 'Not set up yet' : 'Bot is off'}</span>
          <button type="button" className="oc-shell-button-quiet" disabled={!!busy} onClick={() => void run('discord-status', async () => {
            const live = await bridge()?.discord?.status?.();
            if (live) setDiscordLive(live as DiscordLiveStatus);
          })}>Refresh status</button></span>
      </div>
      <button type="button" className="oc-shell-button-quiet" onClick={() => open('https://discord.com/developers/applications', setDiscordNote)}>Open Discord Developer Portal</button>
      <label className="oc-page-field">Bot token<input type="password" autoComplete="new-password" spellCheck={false} aria-label="Discord bot token" placeholder={status?.discord.tokenUnavailable ? 'Saved token could not be opened — replace it' : status?.discord.hasToken ? `Saved · ${status.discord.tokenMasked} — paste to replace` : 'Paste the token from the Discord Developer Portal'} value={dToken} onChange={(event) => setDToken(event.target.value)} /></label>
      <label className="oc-page-field">Application ID<input spellCheck={false} aria-label="Discord application ID" placeholder="Numbers from the General Information page" value={dAppId} onChange={(event) => setDAppId(event.target.value)} /></label>
      <label className="oc-page-field">Who may talk to the bot (one user ID per line)<textarea className="oc-connections-textarea" aria-label="Discord allowlist" rows={3} spellCheck={false} placeholder={'Paste your Discord user ID here'} value={dAllowlist} onChange={(event) => setDAllowlist(event.target.value)} /></label>
      <div className="oc-connections-actions">
        <button type="button" className="oc-shell-button" disabled={!!busy} onClick={saveDiscord}>Save Discord settings</button>
        <button type="button" className="oc-shell-button-quiet" disabled={!!busy || discordDirty || !status?.discord.configured} onClick={testDiscord}>Test saved token</button>
        <button type="button" className="oc-shell-button-quiet" disabled={!status?.discord.hasToken || busy === 'discord-clear'} onClick={clearDiscordToken}>Remove token</button>
        <button type="button" className="oc-shell-button-quiet" disabled={!inviteUrl()} onClick={() => open(inviteUrl(), setDiscordNote)}>Open invite link</button>
        {(botActive || botEnabled) && <button type="button" className="oc-shell-button" disabled={busy === 'discord-stop'} onClick={() => toggleDiscord(false)}>Stop bot</button>}
        {!botActive && <button type="button" className="oc-shell-button" disabled={!!busy || discordDirty || !botConfigured || !normalizedAllowlist.length} onClick={() => toggleDiscord(true)}>Start bot</button>}
      </div>
      <p className="oc-page-note">Ramo remembers Start and Stop across restarts. Replacing the token or Application ID turns the bot off until you start it again.</p>
      <details className="oc-connections-guide">
        <summary>Step-by-step: Discord bot setup (no terminal needed)</summary>
        <ol>
          <li>Choose <strong>Open Discord Developer Portal</strong>, then <strong>New Application</strong>. Give it a name, such as “Ramo”.</li>
          <li>On the <strong>General Information</strong> page, copy the <strong>Application ID</strong> and paste it above.</li>
          <li>Open the <strong>Bot</strong> page → <strong>Reset Token</strong> → copy the token → paste it above. Keep it secret; anyone with it controls your bot.</li>
          <li>Still on the Bot page, turn on <strong>Message Content Intent</strong> (Ramo needs it to read message text). Save.</li>
          <li>Find your own user ID: in Discord open <strong>Settings → Advanced → Developer Mode</strong>, then right-click your name → <strong>Copy User ID</strong>. Paste it in the allowlist above.</li>
          <li>Choose <strong>Save Discord settings</strong>, then <strong>Test saved token</strong>. When it passes, choose <strong>Open invite link</strong> to add the bot to a server you manage. The button needs an Application ID.</li>
          <li><strong>Start bot</strong>, then send the bot a direct message in Discord. Only allowlisted people get answers.</li>
        </ol>
      </details>
      {discordDirty && <p className="oc-page-note">Save your changes before testing or starting the bot.</p>}
      {discordNote ? <p className="oc-page-note" role="status">{discordNote}</p> : null}
    </section>

    {only !== 'discord' && <section className="oc-connections-card" aria-label="Email">
      <h3>Email</h3>
      <p className="oc-page-note">Let Ramo read and send mail for an account you choose. Gmail works out of the box with an App Password; other providers use the presets below or your own server names.</p>
      <div className="oc-settings-row">
        <span className="oc-settings-row-label">Status</span>
        <span className="oc-settings-row-control"><span className="oc-settings-row-value">{status ? status.email.configured ? `Saved account: ${status.email.account}. Test to verify sign-in.` : 'Not set up yet' : 'Checking…'}</span></span>
      </div>
      <label className="oc-page-field">Provider
        <select aria-label="Email provider preset" value={ePreset} onChange={(event) => pickPreset(event.target.value)}>
          {Object.entries(EMAIL_PRESETS).map(([id, preset]) => <option key={id} value={id}>{preset.label}</option>)}
        </select>
      </label>
      <div className="oc-connections-grid">
        <label className="oc-page-field">Email address<input type="email" autoComplete="email" spellCheck={false} aria-label="Email address" placeholder="you@example.com" value={eAccount} onChange={(event) => setEAccount(event.target.value)} /></label>
        <label className="oc-page-field">App password<input type="password" autoComplete="new-password" spellCheck={false} aria-label="Email app password" placeholder={status?.email.passwordUnavailable ? 'Saved password could not be opened — replace it' : status?.email.hasPassword ? `Saved · ${status.email.passwordMasked} — paste to replace` : 'App password (see guide below)'} value={ePassword} onChange={(event) => setEPassword(event.target.value)} /></label>
      </div>
      <details className="oc-connections-guide" open={ePreset === 'custom' || undefined}>
        <summary>Advanced mail server settings</summary>
        <div className="oc-connections-grid">
        <label className="oc-page-field">Receiving mail (IMAP) server<input spellCheck={false} aria-label="IMAP server" value={imapHost} onChange={(event) => setImapHost(event.target.value)} /></label>
        <label className="oc-page-field">Receiving port<input inputMode="numeric" aria-label="IMAP port" value={imapPort} onChange={(event) => setImapPort(event.target.value)} /></label>
        <label className="oc-page-field">Sending mail (SMTP) server<input spellCheck={false} aria-label="SMTP server" value={smtpHost} onChange={(event) => setSmtpHost(event.target.value)} /></label>
        <label className="oc-page-field">Sending port<input inputMode="numeric" aria-label="SMTP port" value={smtpPort} onChange={(event) => setSmtpPort(event.target.value)} /></label>
      </div>
      <div className="oc-connections-checks">
        <label><input type="checkbox" checked={imapSecure} onChange={(event) => setImapSecure(event.target.checked)} /> Receiving uses an encrypted connection (SSL/TLS)</label>
        <label><input type="checkbox" checked={smtpSecure} onChange={(event) => setSmtpSecure(event.target.checked)} /> Start sending-mail encryption immediately. Follow your provider’s instructions; port 465 usually needs this on, port 587 usually needs it off.</label>
      </div>
      </details>
      <div className="oc-connections-actions">
        <button type="button" className="oc-shell-button" disabled={busy === 'email-save'} onClick={saveEmail}>Save email settings</button>
        <button type="button" className="oc-shell-button-quiet" disabled={!!busy || emailDirty || !status?.email.configured} onClick={testEmail}>Test saved sign-in</button>
        <button type="button" className="oc-shell-button-quiet" disabled={!status?.email.hasPassword || busy === 'email-clear'} onClick={clearEmailPassword}>Remove password</button>
      </div>
      <details className="oc-connections-guide">
        <summary>Step-by-step: email setup (no terminal needed)</summary>
        <ol>
          <li>Choose your provider preset above (or Custom and type your mail servers — your provider’s help pages list them).</li>
          <li>Enter the full email address.</li>
          <li>Create an <strong>app password</strong> for that account if your provider supports it. For Google, turn on 2-Step Verification, then visit App passwords and create one named “Ramo”.<button type="button" className="oc-shell-button-quiet" onClick={() => open('https://support.google.com/accounts/answer/185833', setEmailNote)}>Google’s app-password guide</button> Ramo does not support mail accounts that require OAuth sign-in.</li>
          <li>Paste the app password above (spaces are okay — they are removed automatically), choose <strong>Save</strong>, then <strong>Test saved sign-in</strong>.</li>
          <li>If the test fails, re-check the address, that you pasted the newest app password, and the server/port for your provider. Ramo never shows the saved password back.</li>
        </ol>
      </details>
      {emailDirty && <p className="oc-page-note">Save your changes before testing sign-in.</p>}
      {emailNote ? <p className="oc-page-note" role="status">{emailNote}</p> : null}
    </section>}
  </div>;
}
