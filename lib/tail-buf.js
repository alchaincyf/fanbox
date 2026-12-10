'use strict';
// 只留最后 max 个字符的文本缓冲。替代 `(旧 + 新).slice(-max)`：那种写法每来一块终端输出都把整段
// （200KB 中文就是 400KB 内存）复制一遍，多个 agent 一起刷屏时主进程白白搬几百 MB/秒、堆满大字符串等 GC。
// 这里追加只记一块，攒到两倍上限才合并一次，读的时候才拼出完整文本：每个字符平摊只搬常数次。
class TailBuf {
  constructor(max) { this.max = max; this.parts = []; this.len = 0; }
  push(s) {
    if (!s) return;
    this.parts.push(s);
    this.len += s.length;
    if (this.len > this.max * 2) this.compact();
  }
  compact() {
    const t = this.parts.join('').slice(-this.max);
    this.parts = t ? [t] : [];
    this.len = t.length;
  }
  toString() {
    if (this.parts.length > 1 || this.len > this.max) this.compact();
    return this.parts[0] || '';
  }
}
module.exports = { TailBuf };
