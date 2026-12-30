import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import App from './App.js';
import {
  syncDesktopPlatformRootAttributes,
  subscribeDesktopFullscreenState,
} from './desktop/bridge.js';

syncDesktopPlatformRootAttributes(document.documentElement);
subscribeDesktopFullscreenState(document.documentElement);

const container = document.getElementById('root');
if (container === null) {
  throw new Error('index.html must provide a #root element');
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
