# 局域网端口与防火墙放行说明

小马过河Ai-ToolBox 的局域网功能（剪贴板同步、设备绑定、设置同步）在本机会用到三个端口。
首次使用若「发现不了设备」，九成是防火墙没放行。

## 端口清单

| 端口 | 用途 | 谁需要它 | 方向 |
|---|---|---|---|
| **43118** | 设备之间的点对点连接（TCP） | 两台电脑互连 | 入站 + 出站 |
| **43119** | 局域网设备发现（UDP 广播） | 自动发现对方 | 入站 + 出站（UDP） |
| **43120** | 手机浏览器访问电脑 | 手机连电脑 | 入站（TCP） |

只用到局域网（私有网络），**不需要**对公网开放。

## 一条命令放行（管理员 PowerShell）

在「开始」菜单搜 PowerShell，右键选「以管理员身份运行」，粘贴执行：

```powershell
$ports = @(
  @{ P = 43118; N = '小马过河Ai-ToolBox 设备互联' },
  @{ P = 43119; N = '小马过河Ai-ToolBox 设备发现' },
  @{ P = 43120; N = '小马过河Ai-ToolBox 手机访问' }
)
foreach ($item in $ports) {
  foreach ($profile in @('Private', 'Domain')) {
    # TCP
    if (-not (Get-NetFirewallRule -DisplayName "$($item.N) TCP $($item.P)" -ErrorAction SilentlyContinue)) {
      New-NetFirewallRule -DisplayName "$($item.N) TCP $($item.P)" `
        -Direction Inbound -Action Allow -Protocol TCP -LocalPort $item.P `
        -Profile $profile -ErrorAction SilentlyContinue | Out-Null
    }
    # UDP（发现广播用）
    if ($item.P -eq 43119 -and -not (Get-NetFirewallRule -DisplayName "$($item.N) UDP $($item.P)" -ErrorAction SilentlyContinue)) {
      New-NetFirewallRule -DisplayName "$($item.N) UDP $($item.P)" `
        -Direction Inbound -Action Allow -Protocol UDP -LocalPort $item.P `
        -Profile $profile -ErrorAction SilentlyContinue | Out-Null
    }
  }
}
# 出站默认允许，保险起见也显式放行
foreach ($item in $ports) {
  if (-not (Get-NetFirewallRule -DisplayName "$($item.N) 出站 $($item.P)" -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -DisplayName "$($item.N) 出站 $($item.P)" `
      -Direction Outbound -Action Allow -Protocol TCP -LocalPort $item.P `
      -Profile Any -ErrorAction SilentlyContinue | Out-Null
  }
}
'放行完成'
```

## 查看与删除

```powershell
# 查看本项目相关规则
Get-NetFirewallRule | Where-Object { $_.DisplayName -like '*小马过河*' } |
  Select-Object DisplayName, Enabled, Direction, Action | Format-Table -AutoSize

# 卸载时一并删除
Get-NetFirewallRule | Where-Object { $_.DisplayName -like '*小马过河*' } |
  Remove-NetFirewallRule
```

## 手动添加（图形界面）

1. 「控制面板 → 系统和安全 → Windows Defender 防火墙 → 高级设置」
2. 「入站规则 → 新建规则 → 端口」
3. 分别添加 TCP 43118、43119、TCP 43120（发现广播还要加一条 UDP 43119）
4. 「允许连接」→ 勾选「专用」（家里/公司网络），不建议勾「公用」
5. 「允许应用」时选「小马过河Ai-ToolBox」

## 排查清单

发现不了设备时按顺序检查：

1. **两台设备是不是同一个局域网**？手机热点和 Wi-Fi 通常算两个网段。
2. **网络类型是不是「公用」**？公用网络会拦掉入站。
   设置 → 网络和 Internet → 属性 → 网络配置文件类型改成「专用」。
3. **端口有没有被占用**：设置页会显示实际监听端口（43118 被占时会自动回退到随机端口）。
4. **手动连接兜底**：设置 → 局域网剪贴板 → 手动连接，填对方 IP + 对方端口（默认 43118）。
5. **杀毒软件**：某些安全软件会拦自建 TCP/UDP 连接，需单独放行。

## 安全说明

- 三个端口都只用于**局域网内**通信，且设备间连接需要先完成配对（有配对码或担保票据）。
- 未配对的设备发来的剪贴板内容、设置快照都会被直接拒绝。
- 设置快照走的是与云通道相同的加密格式（应用级口令加密），局域网上传输的是密文。
