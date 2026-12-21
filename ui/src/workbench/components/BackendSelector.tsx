// The runtime backend selector in the top bar.
//
// "TRX64 (emulator)" and one C64 Ultimate form: host, port, token (a password field), optionally the address
// the board sends its picture and sound to. A C64 Ultimate is held by one process: the line under the chip says
// who ("held by <client> since <time>"), and "Take" is offered only when nobody holds the selected board. Nothing
// connects to a board until the human presses Check or Select here. Switching asks first, in the shape of the
// project switch (ProjectMismatch): the machine changes, so what is on screen becomes another machine's. The
// token (optional: the server asks the device for it and keeps it) is held in this component's state until the call returns and is never put in browser storage.

import { useCallback, useEffect, useRef, useState } from "react";
import { api, type BackendView, type DeviceRowView } from "../rest-client";
import { getClient } from "../ws-client";

const mono: React.CSSProperties = { fontFamily: "monospace", wordBreak: "break-all" };

interface Target { backend: "emulator" | "c64u"; host?: string; rpcPort?: number; label: string }

const OUTCOME_LABEL: Record<DeviceRowView["outcome"], string> = {
  offered: "ready",
  "not-offered": "not offered",
  held: "held",
  token: "needs its token",
  unreachable: "not reachable",
};

export function BackendSelector({ onChanged }: { onChanged?: () => void }) {
  const [view, setView] = useState<BackendView | null>(null);
  const [open, setOpen] = useState(false);
  const [probe, setProbe] = useState<DeviceRowView | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ target: Target; from: string } | null>(null);
  const [host, setHost] = useState("");
  const [port, setPort] = useState("4312");
  const [token, setToken] = useState("");
  const [streamHost, setStreamHost] = useState("");

  // The selection is the machine's, not this page's: the assistant (or another page) can switch it. The
  // page notices within a couple of seconds, says so, and reconnects to the endpoint /api/config names now.
  const lastKey = useRef<string | undefined>(undefined);
  const [announce, setAnnounce] = useState<string | null>(null);

  const refresh = useCallback(() => {
    api.runtimeBackend().then((v) => { if (v.selection?.key) lastKey.current = v.selection.key; setView(v); }).catch(() => setView(null));
  }, []);
  useEffect(() => { refresh(); }, [refresh]);

  useEffect(() => {
    const timer = setInterval(() => {
      api.runtimeBackend().then((v) => {
        const key = v.selection?.key;
        if (!key) return;
        if (lastKey.current !== undefined && key !== lastKey.current) {
          lastKey.current = key;
          setView(v);
          setProbe(null);
          setAnnounce(`The runtime was switched to ${v.kind === "c64u" ? (v.identity?.label ?? "a C64 Ultimate") : "TRX64 (emulator)"}${v.selection?.by ? ` by ${v.selection.by}` : ""} — this page follows.`);
          getClient().restart();
          onChanged?.();
        } else lastKey.current = key;
      }).catch(() => undefined);
    }, 2000);
    return () => clearInterval(timer);
  }, [onChanged]);

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next) {
      refresh();
      const h = view?.holder;
      if (h?.host && !host) { setHost(h.host); setPort(String(h.rpcPort ?? 4312)); }
    }
  };

  const rpcPort = () => { const n = Number(port); return Number.isInteger(n) && n > 0 && n < 65536 ? n : 4312; };

  const check = async () => {
    if (!host.trim()) return;
    setBusy("check");
    setErr(null);
    try {
      const r = await api.runtimeDevices({ host: host.trim(), rpcPort: rpcPort(), token: token || undefined });
      setProbe(r.devices.find((d) => d.host === host.trim()) ?? null);
    } catch (e: any) { setErr(e?.message ?? String(e)); }
    finally { setBusy(null); }
  };

  const doSelect = async (t: Target, confirmed: boolean) => {
    setBusy(t.host ? `${t.host}:${t.rpcPort ?? 4312}` : "emulator");
    setErr(null);
    try {
      const r = await api.selectRuntimeBackend({ backend: t.backend, host: t.host, rpcPort: t.rpcPort, token: t.backend === "c64u" ? (token || undefined) : undefined, streamHost: t.backend === "c64u" ? (streamHost.trim() || undefined) : undefined, confirmed });
      if (r.needsConfirm) { setConfirm({ target: t, from: r.from ?? "the current runtime" }); return; }
      if (!r.ok) {
        setConfirm(null);
        setErr(r.error ?? `select failed (HTTP ${r.status})`);
        return;
      }
      setConfirm(null);
      setOpen(false);
      setToken("");
      setView(r.view ?? null);
      if (r.view?.selection?.key) lastKey.current = r.view.selection.key;
      setAnnounce(null);
      // The page now talks to another machine: reconnect to whatever /api/config names, and let the
      // tabs pick their session again.
      getClient().restart();
      onChanged?.();
      setProbe(null);
      refresh();
    } catch (e: any) {
      setConfirm(null);
      setErr(e?.message ?? String(e));
    } finally { setBusy(null); }
  };

  const kind = view?.kind ?? "emulator";
  const chipLabel = kind === "c64u" ? (view?.identity?.label ?? "C64 Ultimate") : "TRX64 (emulator)";

  return (
    <div className="backend-selector">
      <button
        type="button"
        className={`backend-chip backend-${kind}`}
        onClick={toggle}
        title={view?.envError ? `The environment names a runtime backend that does not parse: ${view.envError}` : "Which runtime the workbench drives — click to choose"}
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        <span className="backend-dot" />
        {chipLabel}
      </button>
      {view?.holder && view.holder.state !== "this" && <span className="backend-held" id="be923-held-line" style={{ marginLeft: 8, fontSize: 12, color: "#d4a05a" }}>{view.holder.text}</span>}

      {announce && (
        <div className="backend-announce" role="status">
          {announce} <button type="button" onClick={() => setAnnounce(null)}>OK</button>
        </div>
      )}

      {open && (
        <div className="backend-pop" role="dialog" aria-label="Runtime backend">
          <div className="backend-pop-head">
            <strong>Runtime</strong>
          </div>
          {view?.envError && <div className="backend-err">{view.envError}</div>}

          <div className={`backend-row${kind === "emulator" ? " active" : ""}`}>
            <div>
              <div className="backend-row-title">TRX64 (emulator)</div>
              <div className="backend-row-reason">the default; sandboxes, reels and scenario runs always use it</div>
            </div>
            {kind === "emulator"
              ? <span className="backend-badge ok">active</span>
              : <button type="button" disabled={busy !== null} onClick={() => void doSelect({ backend: "emulator", label: "TRX64 (emulator)" }, false)}>Select</button>}
          </div>

          <div className={`backend-row${kind === "c64u" ? " active" : ""}`} style={{ flexDirection: "column", alignItems: "stretch" }}>
            <div className="backend-row-title">C64 Ultimate</div>
            {view?.holder && (
              <div className="backend-row-reason" id="be923-holder">
                {view.holder.state === "this" ? `held by this workbench — C64 Ultimate ${view.holder.host}`
                  : view.holder.state === "other" ? view.holder.text
                  : `${view.holder.text} — nobody holds it`}
              </div>
            )}
            <form className="backend-pw" onSubmit={(e) => { e.preventDefault(); void doSelect({ backend: "c64u", host: host.trim(), rpcPort: rpcPort(), label: `C64 Ultimate ${host.trim()}` }, false); }}>
              <input placeholder="host or address" value={host} onChange={(e) => setHost(e.target.value)} aria-label="host" />
              <input placeholder="port" value={port} onChange={(e) => setPort(e.target.value)} style={{ width: 64 }} aria-label="port" />
              <input type="password" autoComplete="off" placeholder="token (optional)" value={token} onChange={(e) => setToken(e.target.value)} aria-label="token" />
              <input placeholder="stream host (optional)" value={streamHost} onChange={(e) => setStreamHost(e.target.value)} aria-label="stream host" />
              <button type="button" disabled={!host.trim() || busy !== null} onClick={() => void check()}>{busy === "check" ? "Checking…" : "Check"}</button>
              {view?.holder?.canTake
                ? <button type="submit" disabled={!host.trim() || busy !== null}>Take</button>
                : <button type="submit" disabled={!host.trim() || busy !== null || view?.holder?.state === "other"}>Select</button>}
            </form>
            {probe && <div className="backend-row-reason">{OUTCOME_LABEL[probe.outcome]} — {probe.reason}</div>}
            <div className="backend-row-note">Optional: C64RE fetches the token from the device itself the first time and keeps it per board in its state directory, readable only by you.</div>
          </div>
          {err && <div className="backend-err">{err}</div>}
        </div>
      )}

      {confirm && (
        <div role="dialog" aria-modal="true" aria-labelledby="be889-title" style={{
          position: "fixed", inset: 0, background: "rgba(0,0,0,0.7)",
          display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000,
        }}>
          <div style={{
            background: "#1a1a1a", border: "1px solid #d47f00", borderRadius: 6,
            width: 560, maxWidth: "calc(100vw - 32px)", padding: 20, color: "#ccc", fontSize: 13,
            display: "flex", flexDirection: "column", gap: 12,
          }}>
            <div id="be889-title" style={{ fontSize: 15, color: "#f0d9a8", fontWeight: 600 }}>Switch the runtime?</div>
            <div style={{ display: "grid", gridTemplateColumns: "auto 1fr", gap: "4px 12px", fontSize: 12 }}>
              <span style={{ color: "#888" }}>now</span>
              <span style={mono}>{confirm.from}</span>
              <span style={{ color: "#888" }}>switch to</span>
              <span style={mono}>{confirm.target.label}</span>
            </div>
            <div style={{ fontSize: 12, lineHeight: 1.5 }}>
              The machine changes: what is on screen — picture, registers, memory, breakpoints — becomes another machine's.
              {confirm.target.backend === "c64u"
                ? " On a C64 Ultimate, media, PRGs and cartridges reach the machine only after the same bytes passed in the emulator; nothing falls back to the emulator by itself."
                : " The C64 Ultimate is released; its machine keeps running as it is."}
            </div>
            {err && <div style={{ color: "#ff8080", fontSize: 12 }}>{err}</div>}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button id="be889-leave" autoFocus onClick={() => setConfirm(null)} disabled={busy !== null} style={{ fontWeight: 600 }}>Leave it</button>
              <button id="be889-switch" onClick={() => void doSelect(confirm.target, true)} disabled={busy !== null}>
                {busy !== null ? "Switching…" : "Switch"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
