import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App, createAppRouter } from './router';
import '@fontsource-variable/inter'; // self-hosted Inter (no Google Fonts request: privacy, offline)
import './styles/globals.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App router={createAppRouter()} />
  </StrictMode>,
);
