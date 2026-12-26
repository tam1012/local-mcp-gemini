# local-mcp-gemini

**Tiếng Việt** · [English](README.md)

Máy chủ **Model Context Protocol (MCP)** hiệu năng cao viết thuần TypeScript/Node.js, giúp các trợ lý AI trên web (**Gemini Web / App điện thoại**, **Claude.ai**, **ChatGPT**, **Perplexity**) và các ứng dụng trên máy (**Antigravity**, **Claude Code**, **Cursor**, **VS Code**) đọc/sửa file, tìm kiếm mã nguồn, chạy lệnh và chụp màn hình trên máy tính cá nhân một cách an toàn trong phạm vi thư mục cho phép.

---

## Điểm nổi bật về tốc độ & kiến trúc

| Tối ưu | Cách làm |
|---|---|
| **Tìm kiếm Ripgrep native** | Tích hợp sẵn `@vscode/ripgrep` (Rust đa luồng), tự bỏ qua `node_modules`, `.git`, `dist`, `target`, `build` và lọc chặt danh sách chặn. |
| **PowerShell mở sẵn thân thiện diệt virus (Windows)** | Mở sẵn tiến trình `powershell.exe -NoLogo -NoProfile -Command -` sạch (không dùng `-EncodedCommand` hay mã hóa base64 lồng nhau), giảm độ trễ lệnh một dòng từ ~235 ms xuống ~75 ms. Mỗi tiến trình chỉ chạy đúng một lệnh nên các lệnh không dính trạng thái và không chặn nhau; lệnh nhiều dòng hoặc chạy song song dùng tiến trình mới. |
| **HTTP thuần `node:http` & Stateless (không qua Express)** | Xác thực mật khẩu theo thời gian hằng (`timingSafeEqual`) trước khi đọc body, mặc định chạy chế độ **stateless + JSON gọn** (`MCP_STATELESS=true`) nên khởi động lại server giữa chừng hoặc gọi song song nhiều tool từ cloud không bao giờ bị lỗi `404` mất phiên, kèm tự nén `gzip`. |
| **Thao tác gộp giảm vòng gọi mạng** | `project_overview` nắm trọn 1 dự án (cây thư mục + tài liệu + Git + memory) trong 1 lượt; `read_files` đọc song song 20 file; `edit_file` sửa nhiều đoạn nguyên tử trong 1 lượt. |
| **Tự sao lưu & Hoàn tác (`undo_edit`)** | Trước mỗi lần `write_file`, `edit_file`, xóa, hoặc chép/di chuyển đè lên đồ có sẵn, server tự cất bản gốc (50 bản gần nhất, file hoặc thư mục tới 50 MB, nằm ngoài thư mục dự án). Không sao lưu được thì server từ chối thay đổi, trừ khi có `allow_no_backup=true`. |
| **Xem Git chỉ-đọc (`git_inspect`)** | Xem `status`, `diff`, `log`, `branch`, `show` gắn nhãn chỉ-đọc (`readOnlyHint: true`), tự ẩn `.env` và không làm phiền xác nhận như chạy lệnh shell. |
| **Đọc ghi chú đa agent native (tùy chọn)** | Tool `agent_memory` (chỉ đọc) quét song song ghi chú của Antigravity, Claude Code, ZCode, Codex, DSH ngay trong Node.js (~30–70 ms), tự động che mật khẩu/token và cách ly file 2FA. |

### Có gì mới ở `v1.1.4`

**Bản vá bảo mật & ổn định nối tiếp `v1.1.3` — khuyên cập nhật ngay cho mọi người dùng chạy qua tunnel.**

- **Khép kín lỗ hổng `.git` ở `edit_file`:** `edit_file` nay chặn tuyệt đối mọi chỉnh sửa vào `.git` (kể cả qua symlink), đồng bộ với `write_file` và `file_ops`.
- **Không rò khóa MCP ra lệnh shell:** `MCP_API_KEY` và `MCP_URL_API_KEY` bị gỡ khỏi môi trường tiến trình con nên `run_command` hay script bên ngoài không thể đọc được khóa truy cập server.
- **Chặn lách `MCP_DENY_PATHS` & tên Windows:** `file_ops` từ chối di chuyển/xóa thư mục cha chứa đường dẫn bị cấm; bộ lọc file bí mật xử lý luôn biến thể Windows `::$DATA` và dấu chấm/cách cuối; `move` hỗ trợ luôn chuyển xuyên ổ đĩa (`EXDEV`).
- **`git_inspect` & `project_overview` không còn lỗi khi diff lớn:** kết quả vượt 256 KB nay trả về phần đã đọc kèm cảnh báo cắt ngắn thay vì báo lỗi `COMMAND_FAILED`; đồng thời loại trừ cả khóa SSH (`id_rsa`, `id_ed25519`, `id_ecdsa`) và `MCP_DENY_PATHS`, vẫn cho xem diff `.env.example` khi chỉ định rõ.
- **Che mật khẩu kỹ hơn & nhanh hơn ở `agent_memory`:** che trọn mật khẩu có dấu cách trong ngoặc kép (`password = "my secret pass"`), nhận diện thêm khóa Google/Gemini (`AIza...`), AWS (`AKIA...`), Tailscale (`tskey-...`), bot Telegram, mở rộng cách ly file `2fa`/`totp`/`recovery-codes`, và bỏ qua thư mục dự án không liên quan khi tìm kiếm theo dự án.
- **Tối ưu tìm kiếm, chống tràn ngữ cảnh & vận hành:** đẩy danh sách chặn xuống thẳng `ripgrep` (tránh bị file bị cấm nuốt hết hạn mức kết quả), thêm `files_only` cho `grep`, thêm giới hạn mặc định `max_chars` (200K ký tự) cho `read_file`, gia cố callback nén `gzip` (level 3 nhanh hơn) + trả mã lỗi chuẩn `400`/`413`, tự tạo thư mục cha cho `screenshot(save_path)`, thêm mốc thời gian và xoay vòng `server.log` tự động.

<details>
<summary>Các thay đổi ở bản <code>v1.1.3</code></summary>

- **Bảo mật:** một yêu cầu tới đường dẫn `//`, không cần mật khẩu, có thể làm sập server. Công cụ file không còn sửa được thư mục `.git` (trước đây có thể lợi dụng để chạy chương trình qua `git_inspect` dù đã tắt shell).
- **Che mật khẩu trong `agent_memory`** nhận thêm `**Password:** x`, `Mật khẩu: x`, `DB_PASSWORD=x`, bảng Markdown và link có `?key=`. Đây chỉ là lớp che hỗ trợ: đừng lưu mật khẩu trong ghi chú.
- **`run_command`** không còn treo với lệnh nhiều dòng, chương trình chờ nhập liệu, hoặc nhiều lệnh cùng lúc.
- **An toàn dữ liệu:** các lần sửa song song vào một file không còn ghi đè nhau; thư mục bị xóa và file bị chép/di chuyển đè đều được sao lưu; không làm hỏng file không phải UTF-8.
- **Xuống dòng kiểu Windows:** `edit_file` khớp được đoạn nhiều dòng trong file CRLF và giữ nguyên kiểu xuống dòng.
- **Khác:** `gzip` áp dụng cho cả kết quả công cụ, `grep` nhận một file, tìm kiếm báo rõ khi bị cắt giữa chừng, ảnh chụp đủ màn hình khi Windows phóng to, tự khởi động chờ lâu hơn sau khi đăng nhập.

</details>

### Kết quả đo thực tế trên Windows (`v1.1.2` — tự kiểm chứng được)

![Hiệu năng thực tế local-mcp-gemini v1.1.2 trên Windows](assets/benchmark-vi.png)

Đo trên **Intel Core i3-1220P · 16 GB RAM · Windows 10 · Node.js v24.19.0** qua trọn vẹn pipeline **Stateless HTTP** (xác thực constant-time + `PathGuard` + JSON-RPC) trên monorepo mẫu 30 gói (2.502 file mã nguồn + cache `.gitignore`, 15 lượt đo chính + 3 lượt chạy nóng, lấy trung vị `p50`).

| Tác vụ | Phạm vi đo | Cách chạy thường (`p50`) | `local-mcp-gemini` (`p50`) | Tăng tốc |
|---|---|---:|---:|---:|
| `read_files` (10 file) | 10 file TypeScript (~100 KB) | 145,2 ms *(10 lần gọi lẻ)* | **15,4 ms** *(1 lần gọi gộp song song)* | **9,4×** |
| `run_command` (PowerShell)\* \*\* | `Write-Output ok` | 219,6 ms *(mở mới PowerShell)* | **31,7 ms** *(Warm REPL pool)* | **6,9×** |
| `edit_file` (5 đoạn nguyên tử) | Sửa 5 chỗ + tự lưu bản sao `undo_edit` | 75,4 ms *(5 lần sửa lẻ)* | **16,0 ms** *(1 lần sửa gộp + backup)* | **4,7×** |
| `grep` (`"createPrismaClient"`) | 30 gói · 2.502 file + cache `.gitignore` | 275,4 ms *(duyệt JS thuần, 16 luồng)* | **103,9 ms** *(Ripgrep tự đọc `.gitignore`)* | **2,7×** |
| `project_overview` (1 lượt) | Cây thư mục + tài liệu + Git | 177,1 ms *(5 lệnh MCP gọi lẻ)* | **80,0 ms** *(1 lệnh gộp song song)* | **2,2×** |

<details>
<summary>Độ trễ End-to-End từng công cụ (Stateless HTTP · p50 / p95)</summary>

| Công cụ | Tác vụ | Trung vị (`p50`) | `p95` |
|---|---|---:|---:|
| `system_info` | Ping hệ thống qua Stateless HTTP + Auth | **14,8 ms** | 16,6 ms |
| `read_file` | Đọc 1 file TypeScript (~10 KB) | **16,1 ms** | 19,4 ms |
| `edit_file` (×5 + undo) | Sửa nguyên tử 5 đoạn + tự sao lưu hoàn tác | **16,0 ms** | 23,9 ms |
| `find_files` (ripgrep) | Quét glob 30 gói (2.502 file) | **63,0 ms** | 70,0 ms |
| `git_inspect` (`status`) | Xem trạng thái Git chỉ-đọc (không gọi shell) | **63,7 ms** | 70,6 ms |
| `git_inspect` (`log -n 10`) | Xem 10 commit gần nhất (chỉ-đọc) | **63,7 ms** | 70,9 ms |
| `project_overview` | 1 lệnh lấy cây thư mục + docs + Git | **80,0 ms** | 93,2 ms |

</details>

*\*`run_command` được đo khi bật `MCP_ENABLE_SHELL=true` (mặc định chế độ HTTP tắt shell để an toàn). Khi dùng thực tế qua Internet/tunnel (Gemini Web, Claude.ai, ChatGPT), các công cụ gộp như `read_files`, `edit_file`, `project_overview` còn giảm 4–9 vòng đi về qua mạng cho mỗi lượt hỏi.*

*\*\*Ở `v1.1.3`, `run_command` đo được 73,9 ms so với 235,5 ms khi mở mới (3,2×): chậm hơn mức 31,7 ms ở trên vì mỗi lệnh nay có một tiến trình sạch riêng, và đó là cách sửa lỗi treo. Các kết quả khác tương đương hoặc tốt hơn.*

**Tự chạy đo kiểm chứng trên máy của bạn** (tự tạo monorepo mẫu rồi tự xóa sạch sau khi đo):

```powershell
npm run bench
```

---

## Yêu cầu

- **Node.js >= 20.12** (khuyên dùng Node 22/24 LTS).
- Để kết nối với AI trên web (Gemini Web, Claude.ai, ChatGPT): cần **Tailscale Funnel** *(khuyên dùng — miễn phí, có địa chỉ HTTPS cố định)* hoặc **Cloudflare Tunnel**.

---

## Cài đặt nhanh (Windows)

```powershell
git clone https://github.com/tam1012/local-mcp-gemini.git
cd local-mcp-gemini
npm install
npm run build
node scripts/setup.mjs
```

Trình cài đặt `setup.mjs` sẽ hỏi thư mục cho phép, tự sinh 2 khóa bí mật 256-bit (`MCP_API_KEY` và `MCP_URL_API_KEY`), tự điền danh sách chặn bảo mật (`.env`, `.ssh`, trình duyệt, thư mục cấu hình AI...) và ghi vào `.env`.

### Các nút bấm nhấp đúp trên Windows

| File | Tác dụng |
|---|---|
| `start.cmd` | Bật server chạy nền + bật đường hầm Tailscale Funnel |
| `stop.cmd` | Tắt cả server lẫn đường hầm Tailscale Funnel |
| `copy-gemini-url.cmd` | Copy đường link đầy đủ `https://<host>/mcp?key=<key>` vào clipboard (không lộ mật khẩu lên màn hình) |
| `enable-autostart.cmd` | Đăng ký tự động bật ngầm sau khi đăng nhập Windows 15 giây (Windows Task Scheduler) |
| `disable-autostart.cmd` | Hủy chế độ tự động bật cùng Windows |

---

## Kết nối với Gemini Web (`gemini.google.com`)

1. Chạy `start.cmd` (đảm bảo đã cài và đăng nhập [Tailscale](https://tailscale.com), đã bật Funnel 1 lần trên trang quản trị Tailscale).
2. Nhấp đúp `copy-gemini-url.cmd` để copy đường link có sẵn mật khẩu vào clipboard.
3. Mở **https://gemini.google.com** → **Cài đặt** → **Trình kết nối** → **`+ Tuỳ chỉnh`** → dán (`Ctrl + V`) vào ô **URL của máy chủ MCP** → lưu lại và đặt tên (ví dụ `Local PC`).
4. Trong khung chat (cả web và app điện thoại), gõ `@Local PC liệt kê các thư mục dự án giúp anh`.

### Kết nối các nền tảng khác
- **Claude.ai (web/app):** *Settings → Connectors → Add custom connector* → dán cùng URL `https://<host>/mcp?key=<MCP_URL_API_KEY>`.
- **ChatGPT (Plus/Pro):** bật *Developer mode* → *Apps → Create app* → dán URL, chọn *No authentication*.
- **Ứng dụng chạy cùng máy (Claude Code, Cursor, Antigravity...):** dùng chế độ `stdio` (không cần mở cổng):
  ```json
  {
    "command": "node",
    "args": ["D:\\path\\to\\local-mcp-gemini\\dist\\cli.js", "--stdio", "D:\\path\\to\\workspace"]
  }
  ```

---

## Danh sách công cụ MCP

| Nhóm | Công cụ | Mô tả |
|---|---|---|
| **Thư mục & File** | `list_directory`, `directory_tree`, `read_file`, `read_files`, `write_file`, `edit_file`, `file_ops`, `undo_edit` | Duyệt thư mục, đọc nhiều file song song, ghi/sửa nguyên tử, tự sao lưu trước khi sửa/xóa và hoàn tác 1 bước bằng `undo_edit` |
| **Dự án & Git (chỉ đọc)** | `project_overview`, `git_inspect` | 1 lần gọi lấy trọn bức tranh dự án (cây thư mục, `AGENTS.md`/`README`/`package.json`, Git, memory); kiểm tra Git (`status`/`diff`/`log`/`branch`/`show`) không cần chạy shell |
| **Tìm kiếm (Ripgrep)** | `find_files`, `grep` | Tìm tên file theo glob và tìm nội dung văn bản/regex siêu nhanh |
| **Hệ thống & Lệnh** | `run_command`, `system_info`, `get_env_var`, `disk_usage`, `diff_files` | Chạy PowerShell/cmd/bash có timeout + giới hạn output, xem thông tin máy, so sánh file; `get_env_var` chặn toàn bộ biến nhạy cảm |
| **Ảnh & Màn hình** | `read_image`, `screenshot` | Đọc ảnh PNG/JPEG/GIF/WebP và chụp màn hình desktop trả về dạng ảnh MCP |
| **Ghi chú đa agent** | `agent_memory` *(tùy chọn, mặc định tắt)* | Tra cứu chỉ-đọc ghi chú của Antigravity, Claude Code, ZCode, Codex, DSH (`Map` / `Search` / `New` / `Read`) có tự che bí mật và cách ly file 2FA |

---

## Bảo mật

- **Khóa thư mục (PathGuard):** mọi thao tác file đều kiểm tra đường dẫn thật (`realpath`) chống thoát ra ngoài bằng `..` hoặc symlink/junction. Công cụ file không sửa được thư mục `.git`.
- **Chặn file bí mật toàn cục (`MCP_BLOCK_SECRET_FILES=true`):** tự động chặn đọc/tìm kiếm/diff với `.env`, `.env.*`, `*.env`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa`/`id_ed25519` trong mọi dự án con (vẫn cho phép đọc các file mẫu `.env.example`/`.sample`/`.template`).
- **Danh sách chặn (`MCP_DENY_PATHS`):** luôn chặn `.env`, `.ssh`, dữ liệu trình duyệt và thư mục cấu hình agent ngay cả khi nằm trong thư mục cha.
- **Chặn đọc biến bí mật:** `get_env_var` từ chối mọi tên biến chứa `MCP_`, `KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `CREDENTIAL`, `AUTH`, `COOKIE`, `PRIVATE`, `CERT`.
- **Xác thực thời gian hằng:** request không có key bị từ chối `401`, sai key bị từ chối `403` trước khi đọc nội dung body.
- **Khuyến nghị khi mở ra Internet:** giữ `MCP_HOST=127.0.0.1`, coi toàn bộ link có `?key=` như mật khẩu, tắt `MCP_ENABLE_SHELL=false` nếu chỉ cần đọc/sửa file, và chạy `stop.cmd` khi không sử dụng.

---

## Kiểm thử

```powershell
npm run typecheck
npm test
```

## Giấy phép

Phát hành theo giấy phép [MIT](LICENSE).
