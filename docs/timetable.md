# 我的课表

飞书工作台中「我的课表」使用独立 App ID、网页入口、机器人、登录会话和 systemd 服务。签到小助手保留上课免签与工位释放规则，菜单、编辑、审批和课表通知已迁到新应用。两者共用一套成员、分组、课表和审批数据。

## 使用方法

- 本人在周课表中选择学期、周次和课节，可设置单双周。课程与个人考试安排分别首次提交并锁定。修改常规课程由教师或管理员审批，修改考试安排可以由组长或教师审批。审批通过后才会更新考勤和日历。
- 点击「同步日历」再点击「授权并开启同步」，只会连接当前登录成员本人的飞书账号。每个成员需要单独授权。未授权不影响考勤联动。
- 授权后在私密日历「我的课表」内写入未来的课程和考试，默认提前 15 分钟提醒。调课更新原日程，停课只撤销由应用创建的未来日程。考试周采用个人填写的考试安排，过去的日程保留。个人日历的手工修改不会回写课表。
- 课表变更生效时触发同步，服务每 5 秒检查队列，另每 12 小时核对一次。可在同步面板手动触发或重授权。「停止同步」清除本地授权凭据并保留已写入的日程。

## 独立启动与测试

在仓库根目录安装依赖后使用 Node.js 24 或更新版本。以下命令在无正式环境变量的终端运行。

```sh
npm run build
npm test
npm run demo:timetable
```

访问 <http://127.0.0.1:4174/timetable/>。另一个终端执行 `node server.mjs` 可在 4173 查看模拟打卡联动。演示使用 `data/demo.db`，不会发送飞书通知或写入个人日历。`npm run build:timetable` 可单独构建课表。

## 正式环境

1. 使用同一个飞书组织下的两个自建应用。新应用启用网页和机器人，桌面端和移动端默认打开网页。两端主页均为 `https://<主机及端口>/timetable/`，H5 可信域名使用 HTTPS 站点，登录重定向到 `/timetable/auth/callback` 的完整 HTTPS 地址。发布前核对成员范围和外部共享设置。两个应用的可用范围分别维护。
2. 应用身份仅需要 `im:message:send_as_bot`。日历使用用户身份权限 `offline_access`、`calendar:calendar:create`、`calendar:calendar:read`、`calendar:calendar.event:create`、`calendar:calendar.event:update`、`calendar:calendar.event:delete`。首次登录和日历授权分开。
3. 先初始化签到应用的 SQLite 并同步通讯录。每个成员应有唯一的有效 Union ID。课表登录按租户和 Union ID 映射，两个应用的 Open ID 不能互换。课表服务不会初始化正式成员库。
4. 在 `/opt/custom-attendance/.env.timetable` 单独设置下列变量，文件权限为 root 0600。保留加密密钥，更新版本时不要重新生成。

| 变量 | 内容 |
| --- | --- |
| `TIMETABLE_APP_ID`、`TIMETABLE_APP_SECRET` | 课表应用的独立凭据 |
| `TIMETABLE_ORIGIN` | HTTPS 站点，包含实际端口，不带路径和末尾斜线 |
| `TIMETABLE_TENANT_KEY` | 实验室组织的真实租户标识，配置后限制登录租户 |
| `TIMETABLE_ENCRYPTION_KEY` | 32 字节随机值的 64 位十六进制表示，可用 `openssl rand -hex 32` 生成 |
| `TIMETABLE_DB_PATH` | 可选，默认 `data/attendance.db`，须与签到应用一致 |
| `TIMETABLE_STATE_PATH` | 可选，默认 `data/attendance.db.timetable`，存放课表会话、通知、加密授权与日程映射，须与业务库分开 |

5. 先备份代码、站点配置和数据库。SQLite 使用在线备份，核对 `PRAGMA quick_check` 及各表校验值。将同一已测试版本的 `src/`、`apps/timetable/` 和两个构建目录 `frontend/dist/`、`frontend/dist-timetable/` 部署到服务根目录。保留现有凭据和数据目录。安装 [服务文件](../deploy/custom-timetable.service)，将 [Nginx 示例](../deploy/nginx-https.conf) 中的两个课表 location 合并到现有 HTTPS 站点。代理保留 Host、端口及路径，回调地址关闭访问日志。

```sh
systemctl daemon-reload
systemctl enable --now custom-timetable
nginx -t && systemctl reload nginx
systemctl is-active custom-timetable custom-attendance
```

6. 从外网确认 `/timetable/health` 正常、未登录访问 `/timetable/api/me` 返回 401。在工作台核对登录身份和范围。首次切换时待课表可用后再启用新版签到前后端并重启 `custom-attendance`，确认 `/api/users/me/courses` 和 `/api/course-change-requests` 返回 404。再次核对业务库校验值。
7. 如需回退，先停止课表进程，恢复备份的签到代码、静态资源及 Nginx 站点，验证配置后重启签到并重载代理。同步调整飞书工作台的入口。保留两份数据库和密钥，避免用旧备份覆盖运行中产生的业务数据。
