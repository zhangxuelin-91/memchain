import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import TrafficLights from './components/TrafficLights';
// 迁移期入口：三栏布局组件逐步从单文件 index.html 迁入（见 ../docs/ts-migration.md）
function App(){ return <><TrafficLights/><div>忆链 MemChain</div></>; }
createRoot(document.getElementById('root')!).render(<StrictMode><App/></StrictMode>);
