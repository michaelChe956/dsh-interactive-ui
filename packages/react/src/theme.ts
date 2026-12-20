/**
 * 主题端口。
 *
 * 宿主把自己的语义 Token 映射成 CSS 自定义属性与根类名，整体替换默认主题；
 * 共享包的样式只引用这些变量，不写颜色。
 */
export interface Theme {
  /** CSS 自定义属性，键以 `--` 开头；未给出的变量沿用 defaultTheme。 */
  variables?: Readonly<Record<string, string>>;
  /** 加在外壳根元素上的类名。 */
  className?: string;
}

/** 视觉分册 §7 的 17 个颜色变量与字体栈；宿主按同名变量映射自己的语义 Token。 */
export const defaultTheme: Theme = {
  variables: {
    '--ink': '#1f2430',
    '--ink2': '#4a5265',
    '--mut': '#676f83',
    '--line': '#e3e6ee',
    '--bg': '#f3f5f9',
    '--card': '#fff',
    '--blue': '#2f5ce6',
    '--blue-soft': '#eaf0ff',
    '--green': '#0b744f',
    '--green-soft': '#e6f5ee',
    '--orange': '#a05208',
    '--orange-soft': '#fdf1e3',
    '--red': '#c23a3a',
    '--red-soft': '#fbebeb',
    '--purple': '#6b46c1',
    '--purple-soft': '#f1ecfa',
    '--shadow': '0 1px 3px rgba(30,40,70,.06),0 6px 18px rgba(30,40,70,.05)',
    '--iui-font': '"PingFang SC","Microsoft YaHei",sans-serif',
    '--iui-font-mono': 'ui-monospace,Menlo,monospace',
    '--iui-font-size': '14px',
  },
};
