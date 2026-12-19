/** 外壳焦点演示页的宿主侧事件入口：端到端用例用它模拟卡片异步变为只读或被撤权。 */
export interface ShellDemo {
  /** 宿主把卡片切成只读：输入控件被卸载，对话框保留。 */
  readonly(): void;
  /** 宿主撤回访问：卡片只剩安全摘要，对话框保留。 */
  revoke(): void;
}

declare global {
  interface Window {
    iuiShellDemo: ShellDemo;
  }
}

export function installShellDemo(demo: ShellDemo): void {
  window.iuiShellDemo = demo;
}
