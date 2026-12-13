/** Pagina en vivo: la oficina de dontbemichael con los agentes de Cyborg (ver cyborg-bridge.ts). */
import './cyborg-bridge';
import { connect } from './cyborg-bridge';
import '@/design/global.css';
import '@/i18n';
import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { useStore } from '@/store/store';
import { StudioStage } from '@/scene/studio/StudioStage';

document.body.style.margin = '0';
useStore.setState({ agents: [], selectedId: null, needsYouOpen: false, floorView: 'office', godStatus: 'ready' } as never);

function Live() {
  const [config, setConfig] = useState<unknown>({});
  const [conn, setConn] = useState<{ ok: boolean; err?: string }>({ ok: false });
  useEffect(() => connect(
    (agents, cfg) => { useStore.setState({ agents } as never); setConfig(cfg); },
    (ok, err) => setConn({ ok, err })
  ), []);
  return (
    <div style={{ height: '100vh', background: 'var(--cth-bg)', position: 'relative' }}>
      <StudioStage config={config as never} quietCards />
      <div style={{ position: 'absolute', left: 14, bottom: 12, fontSize: 12, fontFamily: 'var(--cth-font-ui)', color: conn.ok ? 'var(--cth-ink-3)' : 'var(--cth-coral-text)' }}>
        {conn.ok ? 'Cyborg: en vivo' : `Cyborg: ${conn.err ?? 'conectando...'}`}
      </div>
    </div>
  );
}
createRoot(document.getElementById('root')!).render(<Live />);
