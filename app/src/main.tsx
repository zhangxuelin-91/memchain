import { Component, StrictMode, type ReactNode } from 'react';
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
import './styles/search-plugins.css';
import './styles/glass.css'; // 0.3.64 磨砂液态玻璃（最后叠加）
import './styles/splash.css'; // 0.3.90 开屏+首界面

class ErrorBoundary extends Component<{ children: ReactNode }, { err: string }> {
  state = { err: '' };
  static getDerivedStateFromError(e: unknown) {
    return { err: e instanceof Error ? e.message : String(e) };
  }
  render() {
    if (!this.state.err) return this.props.children;
    return (
      <div style={{ padding: 40, fontFamily: 'sans-serif', color: '#111' }}>
        <h2>忆链界面出了点问题</h2>
        <p>数据都在本机没丢。点重新加载就能恢复；反复出现把下面这行发给维护者。</p>
        <p style={{ color: '#666', wordBreak: 'break-all' }}>{this.state.err}</p>
        <button onClick={() => window.location.reload()}
          style={{ padding: '10px 22px', borderRadius: 10, background: '#111', color: '#fff', border: 'none', cursor: 'pointer' }}>
          重新加载
        </button>
      </div>
    );
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode><ErrorBoundary><App /></ErrorBoundary></StrictMode>,
);
