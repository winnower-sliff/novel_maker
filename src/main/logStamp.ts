/**
 * 日志行加时间戳（`YYYY-MM-DD HH:mm:ss `）。
 * server.log 是 deploy 把 stdout / stderr 重定向出来的，原先每行没有时间，排障只能靠任务表的时间
 * （2026-12-01 线上实锤：一次误触耗了 10.7 分钟，是从任务表倒推出来的）。
 * 在进程入口把两个标准流的 write 包一层：每个新行的行首盖时间。包 stream.write 而不是 console.*——
 * console.log / warn / error 与直接的 process.stdout.write 都经过它；多行消息（堆栈、报告）逐行盖戳。
 */

function stamp(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

export function stampLogLines(now: () => Date = () => new Date()): void {
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream)
    let atLineStart = true
    stream.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      const text =
        typeof chunk === 'string'
          ? chunk
          : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString('utf8')
      const at = stamp(now())
      const out = text
        .split('\n')
        .map((line, i) => (line && (i > 0 || atLineStart) ? `${at} ${line}` : line))
        .join('\n')
      atLineStart = text.endsWith('\n')
      return write(out, ...(rest as []))
    }) as typeof stream.write
  }
}
