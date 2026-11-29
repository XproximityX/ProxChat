export type LogLevel = 'INFO' | 'WARN' | 'ERR' | 'BLE' | 'PKT';

export interface LogEntry {
  id: string;
  timestamp: string;
  level: LogLevel;
  tag: string;
  message: string;
}

type LogListener = (logs: LogEntry[]) => void;

class MeshDebugLogger {
  private logs: LogEntry[] = [];
  private listeners: Set<LogListener> = new Set();
  private maxLogs = 300;
  private seq = 0;

  private formatTime(date: Date): string {
    const hh = String(date.getHours()).padStart(2, '0');
    const mm = String(date.getMinutes()).padStart(2, '0');
    const ss = String(date.getSeconds()).padStart(2, '0');
    const mss = String(date.getMilliseconds()).padStart(3, '0');
    return `${hh}:${mm}:${ss}.${mss}`;
  }

  log(level: LogLevel, tag: string, message: string) {
    const entry: LogEntry = {
      id: `${Date.now()}_${++this.seq}`,
      timestamp: this.formatTime(new Date()),
      level,
      tag,
      message,
    };
    this.logs.unshift(entry);
    if (this.logs.length > this.maxLogs) {
      this.logs.pop();
    }
    this.notify();
  }

  info(tag: string, msg: string) { this.log('INFO', tag, msg); }
  warn(tag: string, msg: string) { this.log('WARN', tag, msg); }
  err(tag: string, msg: string) { this.log('ERR', tag, msg); }
  ble(tag: string, msg: string) { this.log('BLE', tag, msg); }
  pkt(tag: string, msg: string) { this.log('PKT', tag, msg); }

  subscribe(listener: LogListener): () => void {
    this.listeners.add(listener);
    listener(this.logs);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getLogs(): LogEntry[] {
    return this.logs;
  }

  clear() {
    this.logs = [];
    this.notify();
  }

  exportText(): string {
    return this.logs
      .map((l) => `[${l.timestamp}] [${l.level}] [${l.tag}] ${l.message}`)
      .join('\n');
  }

  private notify() {
    const snapshot = [...this.logs];
    this.listeners.forEach((fn) => fn(snapshot));
  }
}

export const meshLogger = new MeshDebugLogger();
