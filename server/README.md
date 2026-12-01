# 拓荒牌庫伺服器

`server.js` 同時提供網頁（`index.html`、`history.html`、`logic.js`、`ai.js`、`model.js`、`config.js`）、帳號與積分、連線對戰的 API。
不需要安裝任何套件，只要 Node.js 18 以上，也不需要 root 權限。預設 port 為 **7008**（對稱棋是 7007，兩個可以同時跑）。

## 快速啟動

```bash
git clone <你的 repo> ~/dominion
cd ~/dominion
node server/server.js
# 朋友打開 http://<server 的位址>:7008/
```

| 環境變數 | 預設 | 說明 |
|---|---|---|
| `PORT` | `7008` | 監聽的 port |
| `HOST` | `0.0.0.0` | 監聽位址（放在 nginx 或 Tailscale Funnel 後面時用 `127.0.0.1`） |
| `DATA_DIR` | `<專案>/data` | 資料存放處 |
| `ADMIN_TOKEN` | 讀 `data/admin_token` | 管理 API 的密碼（第一次啟動自動產生） |
| `TRUST_PROXY` | （空） | 放在 nginx 或通道後面時設 `1`，限流才會用到真正的來源 IP |
| `ALLOWED_ORIGINS` | `https://brianhsu7476.github.io` | 允許跨網域使用 API 的網頁來源（逗號分隔） |

## 搭配 GitHub Pages + Tailscale Funnel

做法和對稱棋相同（見 symmetricGo 的 `server/README.md`），差別只有 port：
Funnel 對外只能用 443、8443、10000 三個 port，443 已經給對稱棋用的話，這個伺服器就用 8443：

```bash
HOST=127.0.0.1 TRUST_PROXY=1 node server/server.js      # 或用下面的 systemd 服務
ts funnel --bg --https=8443 7008
curl https://<機器名>.<你的 tailnet>.ts.net:8443/api/health  # 應該回傳 {"ok":true,...}
```

然後把 `config.js` 改成：

```js
window.DOM_API = 'https://<機器名>.<你的 tailnet>.ts.net:8443/';
```

commit、push，並在 repo 的 **Settings → Pages** 設定 Source 為 `main` 分支、`/ (root)`。
GitHub Pages 上的網頁可以直接在瀏覽器裡對電腦（不需要伺服器）；連線對戰、登入、計分會連到 `DOM_API`。

## 常駐（systemd 使用者服務）

```bash
mkdir -p ~/.config/systemd/user
cp ~/dominion/server/dominion.service ~/.config/systemd/user/
# 放在 Funnel 後面時，在 [Service] 加上 Environment=HOST=127.0.0.1 與 Environment=TRUST_PROXY=1
systemctl --user daemon-reload
systemctl --user enable --now dominion
journalctl --user -u dominion -f
```

登出後仍要繼續執行：`loginctl enable-linger $USER`。

## 更新

```bash
cd ~/dominion && git pull
systemctl --user restart dominion
```

**換了 `model.js`（重新訓練）要重啟伺服器**，伺服器上的電腦才會用新的模型；網頁上的本機對電腦重新整理就會用到。

## 連線對戰

建立房間時可以選擇：

| 選項 | 可選 |
|---|---|
| 人數 | 2～4 人 |
| 其他座位 | 每個座位各自是真人（用房間代碼邀請）或電腦（強 / 標準 / 簡單） |
| 王國牌 | 隨機 10 種 / 入門推薦 |
| 限時 | 不限時 / 每步 45 秒 / 90 秒 / 3 分鐘；時間到了由電腦（標準）代打，玩家一操作就收回控制權 |

- **隱藏資訊**：規則和電腦都在伺服器上執行，每個連線只收到自己看得到的畫面（自己的手牌），看不到別人的手牌與牌庫順序。觀戰者看不到任何人的手牌。
- **座位**：建立房間會得到 5 碼代碼和邀請連結。座位坐滿就開始，之後進來的人自動觀戰。重新整理或斷線後會回到原座位（座位憑證存在瀏覽器）。
- **先手**：每局隨機決定。
- **認輸**：兩人局對手獲勝；多人局認輸者排最後，其他人依分數排名。
- **伺服器重啟**：房間存在 `data/rooms.json`（setup + 動作紀錄），重啟後重放還原，座位不變。閒置 2 小時（還沒開始的房間 30 分鐘）且沒人連線的房間會被刪除。
- 即時更新使用 Server-Sent Events，經過 Funnel 或從 GitHub Pages 跨網域連線都可以用。

## 帳號、積分與排行榜

- 帳號程式（`accounts.js`）和對稱棋相同：密碼用 scrypt 加鹽雜湊，登入保留 90 天，登入／註冊每個 IP 每分鐘最多 20 次。
- **計分**：只有連線對局計分。名次在某個對手之前，就得到那個對手的分數：
  - 有帳號的真人 10、訪客 5、電腦 強 / 標準 / 簡單 = 10 / 6 / 2。
  - 例：4 人局拿第 1，另外三位是兩台強電腦和一位訪客 → 10 + 10 + 5 = 25 分。
  - 有人少於 8 回合就結束的對局（例如開局就認輸）、自己對自己，不計分。
  - 每次得分記在 `data/points.jsonl`。
- `history.html`：排行榜與自己的對局。

## 紀錄怎麼存

- `data/games/<id>.json`：setup（人數、名字、亂數種子、王國牌）+ 完整動作紀錄 + 結果 + 計分。
  用 `logic.js` 的 `replay(setup, actions)` 就能還原整局的每一步。
- `data/games/<id>.txt`：公開的對局紀錄文字（不含任何人的手牌）。
- `GET /api/games/<id>`：已結束的對局公開完整紀錄；進行中的對局只回傳玩家名字（避免洩漏手牌）。
- 不保存 IP。

## 管理 API

```bash
TOKEN=$(cat ~/dominion/data/admin_token)
curl -H "Authorization: Bearer $TOKEN" http://localhost:7008/api/admin/games          # 所有對局摘要
curl -H "Authorization: Bearer $TOKEN" http://localhost:7008/api/admin/games/<id>.txt # 單局紀錄
```
