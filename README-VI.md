# local-mcp-gemini

**Tiếng Việt** · [English](README.md)

Máy chủ **Model Context Protocol (MCP)** hiệu năng cao viết thuần TypeScript/Node.js, giúp các trợ lý AI trên web (**Gemini Web / App điện thoại**, **Claude.ai**, **ChatGPT**, **Perplexity**) và các ứng dụng trên máy (**Antigravity**, **Claude Code**, **Cursor**, **VS Code**) đọc/sửa file, tìm kiếm mã nguồn, chạy lệnh và chụp màn hình trên máy tính cá nhân một cách an toàn trong phạm vi thư mục cho phép.

---

## Điểm nổi bật về tốc độ & kiến trúc

| Tối ưu | Cách làm |
|---|---|
| **Tìm kiếm Ripgrep native** | Tích hợp sẵn `@vscode/ripgrep` (Rust đa luồng), tự bỏ qua `node_modules`, `.git`, `dist`, `target`, `build` và lọc chặt danh sách chặn. |
| **PowerShell giữ sẵn thân thiện diệt virus (Windows)** | Dùng tiến trình `powershell.exe -NoLogo -NoProfile -Command -` sạch (không dùng `-EncodedCommand` hay mã hóa base64 lồng nhau nên không bị Kaspersky/AV nhận nhầm), giảm độ trễ mỗi lệnh từ ~330 ms xuống ~30 ms. |
| **HTTP thuần `node:http` & Stateless (không qua Express)** | Xác thực mật khẩu theo thời gian hằng (`timingSafeEqual`) trước khi đọc body, mặc định chạy chế độ **stateless + JSON gọn** (`MCP_STATELESS=true`) nên khởi động lại server giữa chừng hoặc gọi song song nhiều tool từ cloud không bao giờ bị lỗi `404` mất phiên, kèm tự nén `gzip`. |
| **Thao tác gộp giảm vòng gọi mạng** | `project_overview` nắm trọn 1 dự án (cây thư mục + tài liệu + Git + memory) trong 1 lượt; `read_files` đọc song song 20 file; `edit_file` sửa nhiều đoạn nguyên tử trong 1 lượt. |
| **Tự sao lưu & Hoàn tác (`undo_edit`)** | Trước mỗi lần `write_file`, `edit_file` hoặc xóa file, server tự cất bản gốc (lưu 50 bản gần nhất ngoài thư mục Git), giúp hoàn tác trong 1 giây nếu AI sửa nhầm. |
| **Xem Git chỉ-đọc (`git_inspect`)** | Xem `status`, `diff`, `log`, `branch`, `show` gắn nhãn chỉ-đọc (`readOnlyHint: true`), tự ẩn `.env` và không làm phiền xác nhận như chạy lệnh shell. |
| **Đọc ghi chú đa agent native (tùy chọn)** | Tool `agent_memory` (chỉ đọc) quét song song ghi chú của Antigravity, Claude Code, ZCode, Codex, DSH ngay trong Node.js (~30–70 ms), tự động che mật khẩu/token và cách ly file 2FA. |

### Kết quả đo thực tế trên Windows (workspace thực tế >15 dự án)

| Tác vụ | Server JS thông thường (cold PS + JS search) | `local-mcp-gemini` | Tăng tốc |
|---|---:|---:|---:|
| `find_files` (`*.md`) | 652 ms | **79 ms** | **8,2x** |
| `grep` (tìm chuỗi toàn thư mục) | 6.624 ms | **748 ms** | **8,9x** |
| `run_command` (PowerShell) | 331 ms | **31 ms** | **10,7x** |
| `agent_memory` (`Map`) | 1.378 ms | **28 ms** | **48,5x** |
| `agent_memory` (`Search`) | 1.957 ms | **72 ms** | **27,2x** |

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

- **Khóa thư mục (PathGuard):** mọi thao tác file đều kiểm tra đường dẫn thật (`realpath`) chống thoát ra ngoài bằng `..` hoặc symlink/junction.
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
