import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
// CSS 模块导入顺序即层叠顺序：变量 → 基础 → 布局 → 各区域 → 通用组件
// （从单文件 frontend/index.html 提取，见 styles/ 各文件头注）
import './styles/tokens.css';
import './styles/base.css';
import './styles/layout.css';
import './styles/sidebar.css';
import './styles/chat.css';
import './styles/composer.css';
import './styles/console.css';
import './styles/settings.css';
import './styles/components.css';
import './styles/panels.css';
import './styles/gaps.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode><App /></StrictMode>,
);
