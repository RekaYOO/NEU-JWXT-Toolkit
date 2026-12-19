# WebVPN 校外访问与认证

Go重构分支已接通智慧东大 App 扫码、微信扫码、账号密码、图形验证码、主动发送短信与短信验证接口，复用原登录页和
认证弹窗。短信验证通过但业务会话未建立时保留session_pending，继续操作只核验会话，不再提交
短信表单。扫码成功必须由学校当前用户接口确认身份；指定账号不匹配时拒绝采用候选会话。
每个浏览器使用独立HttpOnly流程Cookie；知道flow_id也不能操作其他浏览器的候选会话。取消、
退出、账号代次撤销和流程超时阻止旧流程发布登录结果。页面状态/bootstrap可读取本浏览器的待处理挑战。
已接通JWXK/CXCY目标的同账号网关会话合并，保留主教务线路、主Cookie和直连服务令牌。密码
完成网关认证后直接核验目标子服务，不依赖主教务可用；分别返回已认证、不在选课轮次、服务暂不可用。
扫码恢复仍必须核验学校返回的账号，身份无法确认时保留原主会话并提示改用同账号密码。
扫码会话及选择记住密码的会话保存为账号绑定密文；重启可核验保存的WebVPN Cookie，失败不
当作成功。主会话失效和启动恢复已共用后台恢复链：先核验Cookie，再尝试同账号保存密码；直连
提交前明确不可达才切WebVPN，WebVPN明确校园网拒绝才切直连。密码被拒绝不换线，提交后超时
不在同一轮跨线重放。失败按5秒起、最多2分钟退避，同账号不并发恢复。验证码挑战保留原候选
Session，已登录工具箱的同账号页面可继续，后台不发短信；恢复后唤醒成绩追踪并保留原通知激活标记。
未选择记住登录时也可尝试当前内存Cookie恢复，成功后仍不保存到磁盘。
已接通约90秒一次的低频身份核验：临时网络故障不退出登录，明确失效交给共享恢复；仅刷新已记住会话的密文。
一次性远程恢复页及邮件链接已接通，页面只恢复后台会话，不向访客授予普通账号访问权限。
主Runtime缺失时已支持仅供选课任务使用的JWXK独立候选，主登录状态仍保持未登录；重启核验独立Cookie，
撤权后不自动恢复。选课、创院、评教的只读请求共用服务级自动恢复。
教务会话由后台约每 90 秒核验，子服务在实际查询或提交预检时续接。
子服务确认认证失效后沿当前线路使用同账号已保存的密码，并续接已有的短信验证。学校限流、网络故障和不明响应按各自状态处理。
未分类登录表单的专门新 Session 重试及完整真实学校验收仍待完成。

本模块让本地运行的工具箱在校外通过东北大学 WebVPN 访问教务系统。它只代理应用后端发往校内服务的请求，不会把前端页面部署到 WebVPN。

## 刷新时的会话恢复

校内直连与 WebVPN 的主教务查询遇到明确的登录失效提示后，工具箱会启动同账号恢复。成绩、培养计划、课表、科研训练、实验、系统消息、头像和大纲元数据刷新可在恢复成功后续读一次。

遇到含义不明确的 HTTP 403 或服务器错误时，工具箱先检查当前身份。短时间内多个接口接连失败时，会重新进入学校教务首页并复核身份。若首次身份核验和再次进入或核验均报错，恢复器会在新连接上验证已保存的会话。学校持续报错时按退避间隔重试。学校限流期间按提示等待。需要短信时请在原验证窗口继续。已发送的报名、选退等操作仍须核验结果。

## 访问方式

| 模式 | 适用网络 | 认证方式 | 说明 |
| --- | --- | --- | --- |
| `direct` | 校园网 | 学号和密码、智慧东大 App 扫码或微信扫码 | 直接访问教务系统。密码提交前确认线路不可达时自动尝试 WebVPN。 |
| `webvpn` | 校外网络 | 智慧东大 App 扫码（推荐）、微信扫码或账号密码 | 所有目标为 `*.neu.edu.cn` 的业务请求会自动转为 WebVPN 地址。 |

登录页顶部选择访问线路，默认显示密码表单。点击底部的智慧东大或微信按钮，密码区收起并按所选线路生成二维码。再次点击同一按钮可关闭，点击另一种扫码方式会取消旧码并生成新码。切换线路会结束当前扫码并返回密码表单。设备已有缓存时，可以通过单独的“离线查看”入口进入。

密码表单使用原生输入，支持密码管理器自动填充和粘贴。学号与密码有独立标签，密码可切换显隐，键盘焦点有可见提示。

密码提交前若服务端确认直连不可达、连接超时或服务明确要求 WebVPN，页面会自动切换线路并继续一次。学校要求短信二次认证时，页面直接打开图形验证码和短信验证弹窗。密码错误、密码已发送后的超时、浏览器连接超时都不会自动换线重发。WebVPN 明确拒绝校内网络时，页面提示原因并选回直连，等待手动继续。

等待密码登录时，原按钮变为“取消登录”，下方显示当前连接状态。点击后工具箱停止等待，保留表单内容和当前线路，可以立即重新提交或改用扫码登录。已送达学校的请求仍可能由学校处理。短信验证弹窗打开后，可用弹窗内的取消操作结束验证。

## 模块组成

| 位置 | 职责 |
| --- | --- |
| `internal/campus/webvpn.go` | 将普通 HTTP/HTTPS 地址转换为东北大学 WebVPN 地址。保留路径、查询参数、片段和显式端口。 |
| `internal/campus/client.go` | CAS 直连认证、WebVPN 二维码/短信状态机、Cookie 恢复和校内请求自动改写。 |
| `internal/application/auth_keepalive.go` | 低频会话核验、恢复唤醒和进程生命周期内的非阻塞保活。 |
| `internal/application/remote_recovery.go` | 成绩追踪与自动选课共享的一次性远程认证恢复上下文、签名令牌和内存 Flow。 |
| `internal/notifications/mail.go` | 全系统 SMTP 配置、持久化 outbox、去重和失败重试。 |
| `internal/application/api.go` | 对前端提供本地认证 API。 |
| `internal/application/remote_recovery.go` | 对一次性恢复页面提供 token-scoped API。 |
| `frontend/src/pages/LoginPage.js` | 账号密码、二维码面板切换、二维码轮询和短信二次认证弹窗。 |
| `frontend/src/pages/AuthRecoveryPage.js` | 邮件中的独立恢复页面，按上下文续接二维码或短信流程。 |

`campus.Client` 在 `webvpn` 模式下通常会将 `*.neu.edu.cn` 教务业务请求改写为 WebVPN
URL；同类 `Referer` 也会改写，`Origin` 会改为 WebVPN 源站。受控服务请求是例外：
`request_service(...)` 统一复用当前 CAS 身份和底层 Session，为登记过的校园业务系统建立
各自的业务会话。`cxcy` 和 `jwxk` 均可按服务级设置跟随、直连或使用 WebVPN，默认跟随教务。服务级
线路覆盖不会修改教务系统的 `active_mode`，也不会创建第二份凭据或 Cookie 文件。

## 登录流程

### 微信扫码快速登录

1. 前端调用 `POST /api/webvpn/qr/start`，后端创建一个仅在内存中保存的扫码流程。
2. 后端返回 CAS 官方二维码内容、`flow_id`、轮询间隔和过期时间。
3. 前端每隔 `poll_interval` 秒调用 `POST /api/webvpn/qr/status`。
4. 扫码成功后，后端按所选线路完成 CAS 回调。WebVPN 线路同步网关所需的认证 Cookie。普通登录通过教务系统
   当前用户接口校验；服务页传入 `target_service=jwxk|cxcy` 时改为核验对应服务入口。
5. 校验成功后将 Cookie 保存到本地 `data/session.json`。

二维码流程有效期为 180 秒。`flow_id` 仅存在于后端内存；后端重启、取消流程或过期后，必须重新获取二维码。

### 智慧东大 App 扫码登录

1. 前端调用同一 `POST /api/webvpn/qr/start`，请求 `qr_provider="smart_neu"`；后端通过学校统一认证的
   `GET /tpass/qrLogin?action=create` 获取短时令牌和二维码内容。
2. 二维码内容只允许官方 `pass.neu.edu.cn/tpass/qrAuth?t=...` 地址，令牌不写入日志或持久化文件。
3. 前端按学校的两秒间隔调用 `POST /api/webvpn/qr/status`；等待、已扫码和取消/过期状态分别展示，
   不会在未确认时建立会话。
4. 学校返回登录回调后，后端继续使用现有受控跳转、当前用户身份核验和目标服务合并流程；
   身份无法确认或账号不匹配时保留原会话。智慧东大二维码默认 120 秒有效，可在登录面板切换为微信扫码。

### WebVPN 账号密码与短信二次认证

1. 前端调用 `POST /api/webvpn/password/start`。
2. 后端打开 WebVPN 代理的 CAS 登录页，提取隐藏字段和 RSA 公钥，按官网表单格式提交账号密码。
3. 若统一认证页面返回 `form#second_auth_form`，后端提取页面地址和隐藏字段，返回 `status: "sms_required"`、短时有效的 `flow_id` 和验证码图片。
4. 二次认证页面中的图片元素可能是预览图，不能作为验证码端点。后端固定从该页面所在目录请求
   `code?vpn-1&<随机数>`，沿用当前 WebVPN Session 并带页面 Referer；后端会校验响应内容，优先按图片
   magic bytes 修正学校偶尔出现的 `Content-Type: image/jpeg` 但实际为 GIF 的情况，再生成可显示的 data URL。
5. 用户手动填写图形验证码后，明确点击按钮调用 `POST /api/webvpn/sms/send`。WebVPN 网关要求短信接口使用
   `?vpn-12-o2-pass.neu.edu.cn`。`secondAuthCode` 请求体只接收
   `code=<图形验证码>&method=mobile`。短信发送失败或图形验证码错误时会刷新图片并保留当前 Flow。
6. 用户输入短信验证码后调用 `POST /api/webvpn/sms/verify`，后端提交二次认证表单并校验教务系统会话。

Go 版支持 WebVPN 网关代理给自己的 CAS 登录回调。工具箱按顺序跟随同网关的 HTTPS 登录回调和令牌交换，
并以网页导航方式打开教务入口。密码和短信表单均只提交一次，登录成功以教务系统返回的账号身份为准。

短信验证与教务业务会话建立是两个阶段。网关验证通过后，如果首次当前用户查询失败，
后端通过受控 WebVPN 跳转访问教务 CAS 入口，再做一次只读身份核验，不重新提交账号密码或
短信表单。成功仍必须获得真实的当前用户身份，不能仅以网关 Cookie 或前端填写学号判定。

如果会话仍未建立，返回 `status=session_pending`、`sms_verified=true` 和原 `flow_id`。
页面显示“继续建立会话”，不再要求图形验证码或短信。后续 verify 请求可携带空 `code`，
仅当后端原 Flow 已验证短信时才允许跳过短信提交。此阶段 Session 仅在内存中保留五分钟，
不随重试延长；取消、过期或进程重启会结束流程。后台不自动重发短信，各端与远程恢复页
共用这一状态，尚未验证短信的 Flow 仍必须走学校验证码校验。

短信分支由统一认证服务决定；某些账户、设备授信状态或保护期不会触发该分支。未触发并不代表项目跳过了短信流程。待提交表单只存在于内存中，短信验证码按学校约五分钟的有效时间展示；服务器额外保留一分钟请求容错，避免浏览器调度、时钟差或在途请求导致本地提前拒绝，最终有效性仍由学校接口判断。表单绝不会写入 `session.json`、日志或接口响应。

账号密码校验失败时，学校页面可能分别返回“账号不存在”或“密码错误”。工具箱对外统一
显示“账号或密码错误”，避免依据远端提示误判具体是哪一项有误。

## 本地认证 API

所有接口由本地 Go API 服务提供，默认地址为 `http://localhost:8000`。接口请求和响应均使用 JSON。

### 状态与直连登录

| 方法和路径 | 请求字段 | 关键响应字段 |
| --- | --- | --- |
| `GET /api/status` | 无 | `is_logged_in`、`has_credentials`、`has_local_data`、`current_user`、`network_mode`、`storage`、`recovery`、`pending_auth` |
| `POST /api/login` | `username`、`password`、`remember=false`、`network_mode="direct"` | `success`、`message`、`username`、`requires_webvpn`、`network_mode`、`error_code`、`suggestion` |
| `POST /api/logout?clear_data=true` | 查询参数 `clear_data` | `success`、`data_cleared`、`cleared_files` |

`network_mode` 只接受 `direct` 或 `webvpn`。登录页在 WebVPN 模式下使用下述专用接口，而不是 `/api/login`。

`GET /api/auth/pending` 只读取当前进程内是否存在等待前台处理的图形验证码挑战，不触发远端请求，
响应不包含密码、Cookie 或验证码原文；课表和选课后台任务遇到此状态会暂停静默恢复，等待用户在
当前页面完成认证。成绩追踪和自动选课可调用独立远程恢复服务发送通知：未配置重新登录地址时提示
进入工具箱手动登录；配置地址且保存账密已进入同目标短信挑战时，一次性页面直接续接该 Session，
否则先提供二维码重新登录。

Cookie 和已保存账密的自动恢复由进程级认证管理器统一单航班和退避。一次完整恢复链路失败后，
所有页面、缓存刷新和后台任务共享同一个冷却状态，首次等待 5 秒，连续失败逐步延长，最长 2 分钟；
状态读取只返回本地恢复快照，不在浏览器请求内排队执行 CAS 网络访问。成功登录、显式退出或切换账号
会清除该状态。若恢复进入图形验证码/短信阶段，则保留产生挑战的原 Session 等待用户处理，不再按
定时轮询重新提交账密，也不会自动发送短信。

若已有会话的 WebVPN 账密恢复停留在统一认证登录表单、但学校没有给出明确的密码拒绝或验证码挑战，
恢复器会用同账号已保存凭据和全新 Session 在原线路再尝试一次；成功后才替换活动会话。明确密码错误
不会再试，明确超时等网络错误进入共享退避，跨账号保存凭据不得用于这一重试。日志只记录异常类别、
错误类型和错误码，不记录密码或学校响应正文。

`recovery.status` 包含 `idle`、`recovering`、`authenticated`、`retry_wait`、
`interaction_required`、`credentials_invalid` 和 `manual_required`。只有保存密码已被明确拒绝、没有
可用凭据，或学校要求验证码/短信等用户操作时才进入人工路径；网络超时和临时上游失败保持自动恢复
与退避，不立即弹出重新登录对话框。

`/api/login` 的错误字段含义：

| 字段 | 含义 | 推荐处理 |
| --- | --- | --- |
| `WRONG_PASSWORD` | 账号或密码无法通过统一认证 | 检查学号和密码。 |
| `DIRECT_ACCESS_FAILED` | 校内直连不可达、超时或被导向 WebVPN | 检查校园网络；校外切换 WebVPN。 |
| `REQUEST_ERROR` | 页面结构、协议或其他请求异常 | 查看日志后重试。 |

`suggestion` 是面向界面的简短处理建议；客户端不应依赖完整的中文 `message` 判断业务状态。

直连 CAS 首次连接失败或超时后立即返回 `DIRECT_ACCESS_FAILED`，不在一次前台登录请求内
把完整认证流程重试三轮。登录表单发送后发生网络异常时，结果视为不确定，不当作 RSA 公钥
失效继续刷新密钥或重放表单；只有收到明确认证拒绝后的原有公钥核验流程保留。
后台自动恢复仍由 `application.API` 的账号恢复流程统一退避。以上规则由共享后端实现，网页、桌面和
Android 本地版一致；Android 原生桥也必须使用 Axios 的请求期限，不能额外提前中断响应。

WebVPN 专用接口在保留 `message` 和 `status` 的同时返回稳定的 `error_code`。前端应优先按代码分支，
中文消息只用于展示：

| `error_code` | 含义 | 前端处理 |
| --- | --- | --- |
| `WEBVPN_FLOW_MISSING` | 服务端没有对应的内存流程 | 关闭当前弹窗/二维码，提示重新开始登录 |
| `WEBVPN_FLOW_REPLACED` | 流程已被另一轮登录替换 | 丢弃旧表单状态，提示重新开始 |
| `WEBVPN_FLOW_EXPIRED` | 二维码已过期，或短信 Flow 超过五分钟预计窗口及一分钟请求容错 | 关闭旧流程，要求重新输入账号密码 |
| `WEBVPN_CAPTCHA_FETCH_FAILED` | 图形验证码缺失、空响应或无法识别为图片 | 保留页面，允许刷新或重新开始 |
| `WEBVPN_CAPTCHA_INVALID` | 图形验证码为空或官方校验失败 | 保留弹窗，使用返回的新图片重新填写 |
| `WEBVPN_SMS_RATE_LIMITED` | 官方短信发送限流 | 不刷新登录流程，等待官方冷却 |
| `WEBVPN_SMS_PHONE_UNBOUND` | 统一认证未绑定可用手机号 | 停止短信流程，改用扫码或联系学校 |
| `WEBVPN_SMS_INVALID` | 短信验证码错误或过期 | 保留当前流程，允许重新输入 |
| `WEBVPN_UPSTREAM_TIMEOUT` | 学校接口超时 | 不重放写请求，稍后重试 |
| `WEBVPN_UPSTREAM_NON_JSON` | 官方状态接口返回非 JSON | 结束当前轮询/保留表单，提示重新开始 |
| `WEBVPN_UPSTREAM_REDIRECT` | 跳转不在受控官方路径 | 停止流程并要求重新登录 |
| `WEBVPN_SESSION_ESTABLISH_FAILED` | 认证完成但教务会话未建立 | 不标记成功，提示重新认证 |
| `WEBVPN_UNKNOWN_ERROR` | 未分类的上游或本地异常 | 保留错误编号，查看脱敏日志 |

错误响应仍使用 HTTP 200 以兼容既有前端；`success=false`、`status` 和 `error_code` 才是机器可读结果。

### 二维码接口

| 方法和路径 | 请求字段 | 成功响应/状态 |
| --- | --- | --- |
| `POST /api/webvpn/qr/start` | `username`（可选）、`qr_provider`、`network_mode`（省略时为 `webvpn`）、`target_service`（默认 `primary`） | `success`、`flow_id`、`qr_content`、`expires_in`、`poll_interval`、`network_mode` |
| `POST /api/webvpn/qr/status` | `flow_id` | `pending`、`scanned`、`sms_required`、`authenticated`、`expired`、`cancelled` 或 `error` |
| `POST /api/webvpn/qr/cancel` | `flow_id` | `success` |

当状态为 `authenticated` 时，响应可带 `username`。状态为 `error` 时会额外给出 `diagnostics`；其中只包含跳转主机、路径、查询参数名、响应状态和 Cookie 名称等脱敏诊断信息，不含 Cookie 值、票据或二维码 UUID。

### WebVPN 密码和短信接口

| 方法和路径 | 请求字段 | 成功响应/状态 |
| --- | --- | --- |
| `POST /api/webvpn/password/start` | `username`、`password`、`remember=false`、`target_service=primary|jwxk|cxcy`（默认 `primary`） | `status: "authenticated"` 或 `status: "sms_required"`；后者附带 `flow_id`、`expires_in` |
| `POST /api/webvpn/sms/captcha/refresh` | `flow_id` | 学校实时返回的新验证码图片，并以 `expires_in` 重新给出约五分钟预计窗口 |
| `POST /api/webvpn/sms/send` | `flow_id`、`captcha_code` | `status: "sent"`、`expires_in`；只在用户明确点击后发送，成功重发会重置预计窗口 |
| `POST /api/webvpn/sms/verify` | `flow_id`、`code`、`trust_device=false` | `status: "authenticated"`、`username`、`message` |
| `POST /api/webvpn/sms/cancel` | `flow_id` | `success` |

成绩追踪和自动选课任务共享的一次性恢复页使用以下独立接口：

| 方法和路径 | 请求字段 | 用途 |
| --- | --- | --- |
| `GET /api/auth-recovery/{token}/status` | 无 | 只读当前上下文及进程内 Flow 状态 |
| `POST /api/auth-recovery/{token}/start` | 无 | 续接已有短信挑战，或创建新的二维码 Flow |
| `GET /api/auth-recovery/{token}/poll` | 无 | 轮询二维码，并在官方要求时切换到短信阶段 |
| `POST /api/auth-recovery/{token}/captcha/refresh` | 无 | 从当前绑定 Session 刷新图形验证码 |
| `POST /api/auth-recovery/{token}/sms/send` | `captcha_code` | 用户确认图形验证码后主动发送/重发短信 |
| `POST /api/auth-recovery/{token}/sms/verify` | `code`、`trust_device=false` | 提交短信验证码并完成目标服务认证 |
| `POST /api/auth-recovery/{token}/cancel` | 无 | 取消 Flow 并立即使本链接失效 |

授权边界是邮件中的高强度签名 token。它只能操作该 token 绑定的候选 Session，不能访问未绑定的
其他登录流程；成功、取消、主动退出、账号切换或到期后 token 立即失效。链接默认有效 3 小时，
可在系统设置调整新链接的有效期，已创建链接的截止时间不会因刷新、重开 Flow 或重启服务延长。二维码、图形验证码、短信 Flow、
Cookie 和候选 Session 只在内存中存在；持久化状态只保存上下文 ID 与 token 哈希，邮件 outbox 只
保存模板和上下文 ID，真正发送时才生成 URL。服务重启后未到期的已发送链接仍能重新开始二维码流程，但不会
恢复已经丢失的内存验证码 Flow。

恢复链接同时绑定目标服务：成绩追踪使用 `primary`，自动抢课、空位换课和策略投权使用 `jwxk`。
`primary` 成功后原子接管主认证 Session；`jwxk` 成功后只合并 WebVPN 网关 Cookie 和 JWXK 子会话，
或在主会话尚未恢复时保存为自动任务专用候选，不改变主 JWXT 的直连/WebVPN 选择。旧
`/grade-tracking/recovery/` 页面和 `/api/grade-tracking/recovery/` API 已删除，升级前的旧链接
直接失效，也不再绕过 Linux 网站访问密码。

验证码响应中的关键字段：

| 字段 | 含义 |
| --- | --- |
| `captcha_image` | 当前图形验证码的 data URL，仅用于当前弹窗显示 |

短信接口的典型 `message`：

| 返回情况 | 含义 |
| --- | --- |
| `发送过于频繁，请稍后再试` | 官方 `secondAuthCode` 接口限流。 |
| `统一认证未绑定手机号码` | 官方接口返回 `unknow`。 |
| `验证码有误` | 官方接口返回 `codeErr`。 |
| `验证码已超时` | 官方接口返回 `timeout`。 |
| 其他未分类官方状态（例如 `most`） | 当前不猜测其业务含义，返回 `WEBVPN_UNKNOWN_ERROR` 并保留脱敏错误信息；不会自动解除设备或重放短信请求。 |

## 会话恢复与登出

静默恢复失败后会保留当前页面上下文并弹出重新登录入口；登录成功后返回原页面。可用缓存时仍可选择只读离线模式，手动退出登录不会触发自动恢复。

### 校园网环境下的 WebVPN 拒绝

学校网关明确规定 WebVPN 仅供校外访问。在校园网中访问 `webvpn.neu.edu.cn` 时，
可能返回 HTTP 403，并显示“访问被拒绝”以及“校园网用户无需使用WebVPN”等官方提示。
客户端只在响应主机为 `webvpn.neu.edu.cn`、状态为 403 且正文命中这些固定文案时，
将其归类为 `WEBVPN_CAMPUS_NETWORK_BLOCKED`；普通 403 不作此推断。

登录页遇到该错误会停止二维码、账号密码或短信流程，回到账号密码视图并提示切换为
“校内直连”，不会替用户重放正在进行的交互式登录。已有 WebVPN 会话在静默恢复中遇到该错误时，
保留前台页面和已有缓存，并在存在保存凭据时自动尝试校内直连；验证码、短信和远端写操作不会
自动重放。选课页仍提供“直连”和“跟随教务”服务级线路切换。
该错误不会被当作普通密码错误、验证码错误，也不会触发短信重放或选课写操作重放。

登录成功后，认证 Cookie 保存为 `data/session.json`。文件包含：

| 字段 | 含义 |
| --- | --- |
| `version` | 会话文件格式版本。 |
| `username` | 用于核对会话所属账户。 |
| `active_mode` | `direct` 或 `webvpn`，保证服务重启后仍采用正确的访问路径。 |
| `cookies` | Cookie 名称、域、路径、过期时间和敏感 Cookie 值。 |
| `saved_at` | 保存时间戳。 |

应用启动后由保活服务立即唤醒一次恢复，运行中约每 90 秒低频核验活动会话。恢复优先检查内存会话，再尝试 `session.json` 中的 Cookie 和同账号保存凭据；明确线路故障时自动切换直连/WebVPN。WebVPN 恢复若进入短信验证，会把产生挑战的同一个客户端保存为“待认证候选 Session”并交给前台弹窗；后续页面读取和后台任务等待该 Flow 完成、取消或过期，不得再次提交密码表单或替换验证码。系统不会自动发送短信。Flow 过期或用户取消后，才允许下一次正常恢复。

可见只读请求发现重定向或 HTTP 200 登录表单时立即返回统一认证状态，不在该请求中串行等待完整登录链；前端观察本地恢复状态，成功后只重试原只读请求一次。写操作和子会话建立仍在后端独占认证边界内完成，写请求不会被前端自动重放。只有恢复状态确认必须人工处理时，前端才提供重新登录或只读离线模式；该降级不会调用清理数据的登出接口，也不会删除凭据、缓存或用户文档。

前端收到普通 JWXT 业务接口 `401` 时，先通过 `/api/status` 触发一次静默恢复，
并在成功后自动重试原请求一次。JWXK 使用独立的服务级恢复范围：其只读接口
发生 `401` 时检查 `/api/course-selection/jwxk/status` 的
`service_authenticated`，不能用 JWXT 的 `is_logged_in` 代替。JWXK 子会话恢复失败
只影响选课系统当前远端读取，不会触发全局“教务会话已失效”或把用户踢出其他页面；
本地目录和方案仍可继续查看。后台容量、人数等静默刷新失败也只保留旧数据。
多个并发请求按恢复范围共用同一次恢复，原请求最多重试一次。已确认身份后的只读请求可在
四个并发槽内并行网络访问；每个请求使用主 Cookie 的隔离快照，响应 Cookie 只有在未发生并发
更新冲突时才合并回主 Session。认证恢复本身仍由客户端单飞锁保护，新的认证、验证码、
退出或任何写操作继续走独占边界，避免重复启动恢复链和短信 Flow 互相污染。用户主动调用退出接口后
不会执行这一恢复流程。

手动密码、扫码或短信登录成功会推进前端认证代际并销毁旧的失效提示。此前尚未完成的 `401`
恢复结果不得再弹出“教务会话已失效”；它会按新会话重试原只读请求一次。登录页状态探测与用户
提交恰好同时成功时，成功状态和提示按同一键幂等提交，避免重复 Toast 或成功后仍覆盖出失败弹窗。

短信二次认证的登录页、选课页、全局恢复弹窗和邮件恢复页面复用同一个
`WebVPNAuthFields`。桌面弹窗将验证码图片、图形验证码输入和刷新按钮组成一行；窄屏改为
“图片 + 刷新”与整行输入框，短信输入和发送按钮保持紧凑并排。弹窗正文可独立滚动，标题、
关闭入口和底部验证按钮不随正文滚出；手机虚拟键盘出现时使用 `visualViewport` 的实际高度
重新限制弹窗，而不是依赖固定 `100vh`。320px 窄屏和低高度横屏会进一步压缩间距，但不会
隐藏验证码、刷新、发送、重发或最终提交能力。

JWXK 的 `token` Cookie 会同时映射到业务请求的 `Authorization` 头。映射时必须按当前
服务线路和实际 API 路径选择 Cookie：直连请求只使用 `jwxk.neu.edu.cn` 的 token，WebVPN
请求只使用代理域的 token；`/xsxk/profile` 等旧路径 Cookie 不能覆盖适用于
`/xsxk/elective`、`/xsxk/volunteer` 的 `/xsxk` token。只读请求确认 token 被拒绝后，恢复
流程会先删除当前线路的旧 token，再执行 CAS 回调并确认确实取得新 token，不能仅凭“最终回到
JWXK 页面”或 Cookie Jar 中仍存在同名旧值就判定成功。JWXK 子会话失效不会把全局 JWXT
登录标记改成失效；自动任务也不会为了每轮 JWXK 检查先探测一次 JWXT。若 JWXT 当前线路不可达
但 JWXK 直连可用，保存了凭据时允许在同一 Session 内直接针对 JWXK CAS 服务恢复身份。
WebVPN 静默恢复需要短信时仍停止自动恢复并交给用户完成，不会在后台擅自发送验证码。

JWXK 恢复固定从其服务入口 `/xsxk/auth/cas` 发起，再由该入口跳转到 `pass.neu.edu.cn` 并回到
JWXK；不能只从通用教务登录状态推断选课系统是否可用。JWXK 的部分不适用结果源也会返回业务
`401`，只有响应明确包含登录、认证或 token 失效语义，或者实际返回登录 HTML/认证跳转时，才按
子会话失效处理。即使 JWXT 的全局登录标记暂时不可用，只要当前账号的 JWXK token 仍有效，后台
自动任务仍可继续读取；token 被服务端拒绝后才进入上述服务级恢复。

选课系统主页选择 WebVPN 作为线路后，会单独检查 JWXK 的 WebVPN 子会话。即使主教务当前
使用直连，只要存在同账号本地凭据，也会在 JWXK 的 WebVPN CAS 跳转不可用后自动尝试一次
WebVPN 账密登录；该过程保留直连主线路及其非 WebVPN Cookie，只把新取得的网关 Cookie
合并回共享 Session。Cookie 恢复的客户端若缺少内存密码，会在账号一致时先挂载本地已保存
凭据。官方进入验证码、短信保护页或账密恢复失败时，静默流程立即停止，不会在后台擅自处理
验证码。用户可直接在选课主页选择账号密码或微信扫码；两者出现二次认证时复用同一个验证码/
短信弹窗，成功后页面自动重新读取账号资格、轮次和课程目录，无需跳转到登录页。

二维码必须从没有既有 CAS 身份的干净 Session 打开，否则统一认证会直接跳转而不会生成二维码。
系统因此将它保存为“待认证候选 Session”：普通登录成功后原子替换活动身份；JWXK 定向恢复
成功后只把候选 Session 的 WebVPN 网关 Cookie 合并到当前同账号活动 Session，不改变主教务
线路。取消或失败只丢弃候选 Session；候选 Session 不得被课程、成绩或后台任务用于业务请求。

对 `target_service=jwxk`，CAS/短信表单成功和 JWXK 可用性是两个结果：验证码提交成功后即保留
新 WebVPN 网关会话；随后 JWXK 超时、未开放或没有服务 token 时由选课状态接口显示为服务
不可用，不得把它回退成“短信验证失败”并要求用户重复获取验证码。

JWXK 的 WebVPN CAS 链可能从代理后的 `/xsxk/auth/cas` 返回普通的 `http://pass.neu.edu.cn/tpass/login`，
也可能返回 WebVPN 已转换的 `/http/<代理主机>/tpass/login`（含标准 80 端口形式），CAS 又返回
普通 JWXK 回调地址。两种形式都必须在下一次请求前将上游 CAS 升级为 HTTPS。已代理形式仅接受
HTTPS 网关、标准端口、无用户信息、官方 CAS 主机及精确 `/tpass/login` 路径，保留原查询参数；
其他 HTTP 代理目标仍拒绝。不能直接用只允许 HTTPS 上游的服务 URL 还原器拒绝这一官方跳转，
否则会错误进入“网关登录失效”的恢复循环。CAS 与 JWXK 回调始终经过同一受控 WebVPN 转换入口。

选课页面先通过 `GET /api/course-selection/jwxk/status?probe=false` 读取本地线路，再进行远端核验。
“跟随教务”的有效线路不依赖远端成功；超时必须结束加载并保留历史工作台，旧核验不能覆盖
线路切换或新认证结果。定向认证已返回 `not_in_selection_round` / `service_unavailable` 时直接展示
该结果，不立刻再次核验并覆盖成“登录失效”；用户仍可手动重新检测。

JWXK 直连核验允许使用同账号已有或保存的密码，针对 JWXK 的直连 CAS 回调建立子会话，
不调用主教务登录检查或 WebVPN 恢复。这样在校外通过 WebVPN 登录后回到校园网，也能单独
切换选课为直连，无需全局退出。WebVPN 状态核验在保存凭据可用时会自动执行一次同账号账密
恢复，并保留主教务线路；只有官方进入验证码/短信流程、凭据明确失效或没有凭据时才转交用户。
`probe=false` 始终只读取本地配置。直连服务认证刷新公钥时会清理 CAS Cookie，共享客户端
须保留其他主机的 Cookie，并在成功、失败后恢复主线路、持久化合并结果；此保护同时适用于 CXCY。

WebVPN 不会把上游 JWXK 的 `token` 直接写入本地 HTTP Cookie Jar；浏览器端由网关注入脚本通过 `/wengine-vpn/cookie?method=get` 读取虚拟 Cookie。后端在 WebVPN 模式下复用同一官方机制，从受控的 JWXK 主机和请求路径读取虚拟 `token`，只在内存中缓存并映射为 `Authorization`。直连模式仍读取 `jwxk.neu.edu.cn` 的真实 Cookie，二者不能混用。

JWXK 账号信息接口还需要表单 `token`，共享客户端在每次请求及允许的认证重试前，用同一次
token 解析结果同步填写表单和请求头。不能只更新请求头而重用恢复前的表单；凭据绑定仅登记
在只读 `/xsxk/web/studentInfo` 路径，不改写选课提交参数，也不增加写请求重试。

JWXK 账号轮次需要从公开首页补齐课程范围时，也必须通过 `request_service` 使用当前有效
线路和共享 Session；不得在 WebVPN 流程内另建直连客户端。账号已提供菜单或课程类型时
省略这次补齐请求。网络失败和菜单缺失不能被当作本轮无课程。

截至 2026 年 8 月 15 日，JWXK 的 HTTPS 服务入口实际会返回指向
`http://pass.neu.edu.cn/tpass/login` 的绝对重定向。客户端只对“官方统一认证域名 + 精确
`/tpass/login` 路径 + 标准 HTTP 端口”这一种情况在发送下一跳前强制升级为 HTTPS；不会真的通过
明文 HTTP 发送 Cookie 或 CAS ticket，也不会因此放宽其他不受信任跳转。

`session.json` 未加密，应仅保存在受信任的本地用户目录中，且绝不可分享或提交。勾选“记住密码”还会启用本地自动登录配置；公共设备不建议勾选。

`POST /api/logout` 会取消未完成的二维码/短信流程、清除内存 Cookie、删除持久化会话，并可按 `clear_data` 清理本地业务数据。
网站访问密码和 NEU 账号登录使用独立的自动填充分区与字段名。两款 Android 应用接入系统自动填充，在密码认证成功后请求系统保存。请在 Android 的自动填充设置中选用 1Password 或其他密码管理器，由该服务决定何时提示与如何匹配条目。填充完成后可直接提交。后端还会对学号执行 Unicode NFKC 规范化并
去除首尾空白（密码保持原样），全角数字和移动端复制产生的首尾空格不会被提交给统一认证；
学号内部空白或控制字符会在本地直接拒绝。

登出会先以最高优先级在共享远端 Session 队列中建立屏障，再立即撤销内存身份和提升 identity
epoch。正在执行的单个远端请求不会被强制中断，但尚未执行的登录和读取不能越过登出清理；
若旧认证请求在首次撤销后才返回，登出会再次撤销其迟到结果。这样可避免 Linux 上学校接口缓慢
时，旧登出在用户重新登录后删除新保存的 Cookie、凭据或短信 Flow。

用户主动退出或退出离线模式时，前端在当前标签页的 `sessionStorage`
写入主动退出标记。App 启动检查、登录页状态检查和业务 `401` 恢复都会
尊重该标记，不再静默登录；密码、二维码或短信明确登录成功后清除标记。
因此同一标签页刷新仍保持退出状态，关闭窗口或打开新标签页视为新的使用
会话，可以继续按“记住登录”设置自动恢复。

## 日志与排障

### 创院服务与共用前台恢复

四节活动的“创院系统线路”与选课系统共用 `ServiceRouteControl`、`ServiceAuthNotice` 和
`ServiceWebVPNLogin`。服务目标贯穿二维码、短信和提交过程；待认证快照也包含
`target_service`，当前服务页负责自己的弹窗，其他页面仍可通过全局弹窗完成待认证挑战。
服务恢复成功不重新初始化主教务页面。CXCY 不采用 JWXK 的 token/Authorization 协议，
而是核验自身 CAS 回调和受保护参与列表。创院定向恢复不新增后台任务或邮件恢复链接。

定向扫码另需核验实际扫码账号，不能把二维码启动时预填的学号作为身份凭证。目前使用已有的
JWXT 当前用户只读接口确认候选 Session 的账号；这一步不切换主会话或线路。若该身份接口
不可用，则返回 `WEBVPN_ACCOUNT_UNVERIFIED`，保留原登录并提示改用账号密码恢复；
账号不一致返回 `WEBVPN_ACCOUNT_MISMATCH`，不合并候选 Cookie。CXCY 的业务可用性
仍以自己的服务入口判断，密码恢复不依赖此额外扫码身份核验。

CXCY 页面、分页和证书中的 WebVPN URL 使用 `WebVPNUrlCodec.restore_service_url`
还原为登记源站地址；该方法只接受指定主机的 HTTPS 代理前缀，不是任意 URL 解密代理。
还原后的路径继续接受业务白名单和证书大小限制。配置和 API 见
[导出中心与四节活动](导出中心与四节活动.md#认证与网络)。

图形验证码被官方拒绝时，后端刷新图片后仍返回 `success=false`、
`status=captcha_invalid`、`captcha_invalid=true` 和 `WEBVPN_CAPTCHA_INVALID`；
图片刷新结果不得覆盖此次操作的失败状态。普通登录、全局认证恢复、选课与邮件恢复页面
保留弹窗/流程，展示新图并清空图形及短信旧输入，只有用户重新点击获取才发送短信。
新图片加载超时或失败时清除旧图，提示手动刷新；没有有效图片时发送按钮不可用。
明确的短信验证码错误只提示短信错误，不刷新图片或自动重发短信。

短信成功后应立即完成身份接管并让当前页面显示成功，不需要刷新网页。远程恢复服务的
成功清理只撤销内存 Flow，不嵌套申请远端 Session 锁；排队等待时也不占住恢复上下文锁，
避免连带阻塞课表、成绩等读取。

邮件恢复页面区分“短信 Flow 已失效”和“链接已失效”：前者使用同一链接重新开始登录，
后者不能继续使用。页面不会把短信发送失败的响应显示为“已发送”，成功状态也不会被
此前尚未返回的轮询结果覆盖。重新打开仍有效的短信挑战会保留它，刷新图片和手动重发
仍走原有接口；后台不会自动发短信。

日志位于 `data/logs/`，该目录和所有会话文件均被 `.gitignore` 排除。WebVPN 密码、验证码与短信流程记录：

- 登录页和表单提交的 HTTP 状态、最终跳转主机与路径；
- 是否检测到二次认证表单；
- 官方 `secondAuthCode` 的状态和返回字段名；
- 验证码图片请求是否返回受支持的图片类型；
- 最终会话校验结果。

日志不得记录密码、图形验证码、短信验证码、验证码图片、Cookie 值、CAS ticket、二维码 UUID 或完整重定向查询串。排障时可提供相关时间段的脱敏日志，不要直接分享 `data/session.json`。

## 开发注意事项

- WebVPN URL 的主机加密规则集中在 `WebVPNUrlCodec`；网关规则变化时只修改该模块。
- 二维码和短信 `flow_id` 是单进程内存状态。部署多个后端进程时，需要使用粘性会话或共享的短期状态存储。
- 对校内服务增加新 API 时，应继续向业务层传递原始校内 URL，由 `campus.Client._session_request()` 统一改写，不要在每个业务模块手工拼接 WebVPN 地址。
- 跨业务系统必须通过代码登记的 service 白名单接入。service 固定主机、CAS 回调和允许
  路径，不接受调用方提供任意 URL；所有服务仍共享当前 Session、恢复流程和远端互斥。
- 认证接口只用于本机服务；不要暴露到公网，也不要将 `data/` 目录纳入版本控制。
