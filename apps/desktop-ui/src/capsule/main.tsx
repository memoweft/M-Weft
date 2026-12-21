import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { CapsuleApp } from './CapsuleApp';

const mountEl = document.getElementById('capsule-mount');
if (mountEl) {
  createRoot(mountEl).render(
    <StrictMode>
      <CapsuleApp />
    </StrictMode>,
  );
}
