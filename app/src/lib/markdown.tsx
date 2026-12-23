// 安全 Markdown 渲染：纯 React 节点拼装，永不 dangerouslySetInnerHTML，
// 模型/附件里的 HTML 只会当文字显示。支持标题/列表/引用/表格/代码块/
// 行内代码/粗斜体/删除线/链接/图片；链接与图片只放行 http(s)（图片另放
// data:image），javascript: 等协议降级为纯文字。
import { Fragment, type ReactNode } from 'react';
import { copyText } from './ui';

const SAFE_LINK = /^(https?:\/\/|mailto:)/i;
const SAFE_IMG = /^(https?:\/\/|data:image\/)/i;

// 行内：代码 > 图片 > 链接 > 粗体 > 删除线 > 斜体 > 裸链接，顺序即优先级
const INLINE_RE = new RegExp([
  '`([^`\\n]+)`',                                   // 1 行内代码
  '!\\[([^\\]]*)\\]\\(([^)\\s]+)\\)',               // 2,3 图片
  '\\[([^\\]]+)\\]\\(([^)\\s]+)\\)',                // 4,5 链接
  '\\*\\*([^*\\n]+)\\*\\*',                          // 6 粗体 **
  '__([^_\\n]+)__',                                  // 7 粗体 __
  '~~([^~\\n]+)~~',                                  // 8 删除线
  '\\*([^\\s*][^*\\n]*?)\\*',                        // 9 斜体 *
  '(?<![\\w/])_([^\\s_][^_\\n]*?)_(?![\\w/])',       // 10 斜体 _
  '(https?:\\/\\/[^\\s<>\\)\\]]+)',                   // 11 裸链接
].join('|'), 'g');

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  // 每层递归独立正则实例：共用全局 lastIndex 会被内层重置导致外层死循环
  const re = new RegExp(INLINE_RE.source, 'g');
  let i = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const key = `${keyPrefix}-${i++}`;
    const [, code, imgAlt, imgSrc, linkText, linkHref, bold1, bold2, strike,
      italic1, italic2, bare] = m;
    if (code !== undefined) out.push(<code key={key}>{code}</code>);
    else if (imgSrc !== undefined) {
      out.push(SAFE_IMG.test(imgSrc)
        ? <img key={key} className="md-img" src={imgSrc} alt={imgAlt} loading="lazy" />
        : <Fragment key={key}>{m[0]}</Fragment>);
    } else if (linkHref !== undefined) {
      out.push(SAFE_LINK.test(linkHref)
        ? (
          <a key={key} href={linkHref} target="_blank" rel="noreferrer noopener">
            {renderInline(linkText, key)}
          </a>
        )
        : <Fragment key={key}>{linkText}</Fragment>);
    } else if (bold1 !== undefined || bold2 !== undefined) {
      out.push(<strong key={key}>{renderInline(bold1 ?? bold2, key)}</strong>);
    } else if (strike !== undefined) {
      out.push(<del key={key}>{renderInline(strike, key)}</del>);
    } else if (italic1 !== undefined || italic2 !== undefined) {
      out.push(<em key={key}>{renderInline(italic1 ?? italic2, key)}</em>);
    } else if (bare !== undefined) {
      const href = bare.replace(/[，。；、.!?]+$/, '');
      out.push(
        <a key={key} href={href} target="_blank" rel="noreferrer noopener">{href}</a>,
      );
      if (href.length < bare.length) out.push(bare.slice(href.length));
    }
    last = m.index + m[0].length;
    if (m[0].length === 0) re.lastIndex++;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

interface ListItem { depth: number; ordered: boolean; text: string; checked?: boolean; num?: number }

function renderList(items: ListItem[], keyPrefix: string): ReactNode {
  // 按 depth 递归分组：同层同类（有序/无序）合成一个列表
  const build = (start: number, depth: number): [ReactNode[], number] => {
    const nodes: ReactNode[] = [];
    let i = start;
    while (i < items.length && items[i].depth >= depth) {
      if (items[i].depth > depth) break;
      const ordered = items[i].ordered;
      const startNum = items[i].num;
      const lis: ReactNode[] = [];
      while (i < items.length && items[i].depth === depth
        && items[i].ordered === ordered) {
        const it = items[i];
        i++;
        let children: ReactNode = null;
        if (i < items.length && items[i].depth > depth) {
          const [sub, next] = build(i, items[i].depth);
          children = sub;
          i = next;
        }
        lis.push(
          <li key={`${keyPrefix}-li${i}`}>
            {it.checked !== undefined && (
              <input
                type="checkbox" checked={it.checked} disabled
                title="回复里的任务清单（只读展示，不能勾选）"
              />
            )}
            {renderInline(it.text, `${keyPrefix}-li${i}`)}
            {children}
          </li>,
        );
      }
      nodes.push(ordered
        ? <ol key={`${keyPrefix}-ol${i}`} start={startNum}>{lis}</ol>
        : <ul key={`${keyPrefix}-ul${i}`}>{lis}</ul>);
    }
    return [nodes, i];
  };
  return <Fragment key={keyPrefix}>{build(0, items[0]?.depth ?? 0)[0]}</Fragment>;
}

const splitRow = (line: string): string[] =>
  line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());

/** Markdown 文本 → React 节点（块级解析，流式未闭合代码块也能渲染） */
export function Markdown({ text }: { text: string }): ReactNode {
  const lines = text.split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  let k = 0;
  const key = () => `md${k++}`;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }

    // 代码块 ```lang ... ```（未闭合时吃到文末，流式输出不闪烁成段落）
    const fence = line.match(/^```(\S*)\s*$/);
    if (fence) {
      const buf: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) buf.push(lines[i++]);
      i++; // 跳过闭合围栏（文末未闭合时越界无害）
      const code = buf.join('\n');
      blocks.push(
        <div className="md-code" key={key()}>
          <div className="md-code-bar">
            <span>{fence[1] || 'code'}</span>
            <button
              type="button"
              onClick={(e) => {
                const btn = e.currentTarget;
                void copyText(code)
                  .then((ok) => { btn.textContent = ok ? '已复制' : '复制失败'; })
                  .finally(() => setTimeout(() => { btn.textContent = '复制'; }, 1500));
              }}
            >复制</button>
          </div>
          <pre><code>{code}</code></pre>
        </div>,
      );
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      const level = heading[1].length;
      const Tag = `h${Math.min(level + 2, 6)}` as 'h3' | 'h4' | 'h5' | 'h6';
      blocks.push(
        <Tag className={`md-h md-h${level}`} key={key()}>
          {renderInline(heading[2].trim().replace(/\s+#+$/, ''), key())}
        </Tag>,
      );
      i++;
      continue;
    }

    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      blocks.push(<hr className="md-hr" key={key()} />);
      i++;
      continue;
    }

    if (/^\s*>/.test(line)) {
      const buf: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        buf.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      blocks.push(
        <blockquote className="md-quote" key={key()}>
          <Markdown text={buf.join('\n')} />
        </blockquote>,
      );
      continue;
    }

    // 表格：| a | b | 下一行 |---|---|
    if (line.includes('|') && i + 1 < lines.length
      && /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1])
      && lines[i + 1].includes('-')) {
      const head = splitRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(splitRow(lines[i++]));
      }
      blocks.push(
        <div className="md-table-wrap" key={key()}>
          <table className="md-table">
            <thead><tr>
              {head.map((c, j) => <th key={j}>{renderInline(c, `${key()}-th${j}`)}</th>)}
            </tr></thead>
            <tbody>
              {rows.map((r, ri) => (
                <tr key={ri}>
                  {head.map((_, ci) => (
                    <td key={ci}>{renderInline(r[ci] ?? '', `${key()}-td${ri}-${ci}`)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    const listMatch = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.+)$/);
    if (listMatch) {
      const items: ListItem[] = [];
      while (i < lines.length) {
        const mm = lines[i].match(/^(\s*)([-*+]|\d+[.)])\s+(.+)$/);
        if (!mm) break;
        let body = mm[3];
        let checked: boolean | undefined;
        const task = body.match(/^\[([ xX])\]\s+(.+)$/);
        if (task) { checked = task[1].toLowerCase() === 'x'; body = task[2]; }
        items.push({
          depth: Math.floor(mm[1].replace(/\t/g, '  ').length / 2),
          ordered: /\d/.test(mm[2]), text: body, checked,
          num: /\d/.test(mm[2]) ? parseInt(mm[2], 10) : undefined,
        });
        i++;
      }
      blocks.push(renderList(items, key()));
      continue;
    }

    // 段落：连续普通行合并，行内换行保留为 <br>
    const buf: string[] = [];
    while (i < lines.length && lines[i].trim()
      && !/^```/.test(lines[i]) && !/^#{1,6}\s/.test(lines[i])
      && !/^\s*>/.test(lines[i])
      && !/^(\s*)([-*+]|\d+[.)])\s+/.test(lines[i])
      && !/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(lines[i])) {
      buf.push(lines[i++]);
    }
    blocks.push(
      <p key={key()}>
        {buf.map((l, j) => (
          <Fragment key={j}>
            {j > 0 && <br />}
            {renderInline(l, `${key()}-p${j}`)}
          </Fragment>
        ))}
      </p>,
    );
  }
  return <div className="md">{blocks}</div>;
}
