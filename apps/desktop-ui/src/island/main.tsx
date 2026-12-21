import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createIslandBootstrap, IslandApp } from './IslandApp';

const bridge = createIslandBootstrap();

function mountIslandRoot() {
  const existing = document.getElementById('mweft-react-island-root');
  const host = existing ?? document.createElement('div');
  host.id = 'mweft-react-island-root';
  host.style.display = 'contents';
  if (!host.isConnected && document.body) {
    document.body.appendChild(host);
  }
  createRoot(host).render(
    <StrictMode>
      <IslandApp bridge={bridge} />
    </StrictMode>,
  );

  // Guard against any legacy shell script replacing document.body children
  const reattach = () => {
    if (!host.isConnected && document.body) {
      document.body.appendChild(host);
    }
  };
  document.addEventListener('DOMContentLoaded', reattach, { once: true });
}

if (document.body) {
  mountIslandRoot();
} else {
  document.addEventListener('DOMContentLoaded', mountIslandRoot, { once: true });
}
