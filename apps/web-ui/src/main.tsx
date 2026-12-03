import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import App from './App.js';

const container = document.getElementById('root');
if (container === null) {
  throw new Error('index.html must provide a #root element');
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
