import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
// 构建产物输出到 ../frontend-dist，sidecar/Tauri 后续切换加载；热更新包改为打包该目录
export default defineConfig({ plugins:[react()], base:'./',
  build:{ outDir:'../frontend-dist', emptyOutDir:true },
  server:{ proxy:{ '/api':'http://127.0.0.1:17890' } } });
