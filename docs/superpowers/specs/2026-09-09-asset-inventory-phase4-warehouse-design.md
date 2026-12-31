# Tài sản & Kho — Giai đoạn 4: Kho (nhập–xuất–tồn, đồ vải luân chuyển, thực phẩm/lô)

**Status:** Đang chờ user duyệt spec.

## 0. Bối cảnh chung

Đây là Giai đoạn 4 trong lộ trình 6 giai đoạn của yêu cầu gốc (§12): "Kho, đơn vị, đồ luân chuyển, thực phẩm và giao dịch." Giai đoạn 1–3 đã hoàn tất và đang chạy production:

- **Giai đoạn 1** (khảo sát): tái sử dụng 4 role (`admin`/`manager`/`reception`/`observer`), bảng `rooms` có sẵn, R2 bucket `RECEIPTS`, `audit_log`.
- **Giai đoạn 2**: `asset_categories` (danh mục 2 tầng, 8 `management_type` cố định), `asset_locations` (vị trí hợp nhất phòng/kho/khu vực chung — đã seed 16 phòng + 5 kho gợi ý BP/TB/DK/TP/NB + 5 khu vực chung), `asset_source_documents`/`asset_source_rows` (Lớp 1, 64 dòng Phụ lục II bất biến).
- **Giai đoạn 3a**: bảng `assets` (Lớp 3, tài sản vận hành thật), luồng đối chiếu 64 dòng nguồn → tài sản, mã QR, ảnh.
- **Giai đoạn 3b**: đợt kiểm kê từng phòng (`asset_inventory_batches`/`asset_inventory_lines`), xoá tài sản có phân quyền riêng (`can_delete_asset`).

### Ranh giới với phần đã có

Trong 8 `management_type` của `asset_categories`, **4 nhóm đã được Giai đoạn 3a/3b phục vụ đủ** (không thuộc phạm vi giai đoạn này): `infrastructure`, `individual_device`, `device_set`, `durable_goods` — đây là hàng đếm-theo-số-lượng-định-kỳ (giường, nệm, dép, đũa, muỗng, âm thanh...), quản lý qua hồ sơ `assets` + đối chiếu bàn giao + kiểm kê từng phòng, không cần sổ nhập-xuất-tồn. Việc tạo các danh mục này (nếu chưa có) và đối chiếu chúng từ 64 dòng nguồn là **thao tác nhập liệu trên UI đã có**, không phải việc của giai đoạn này.

**Giai đoạn 4 chỉ phục vụ 4 nhóm còn lại**: `consumable` (vật tư tiêu hao), `spare_part` (phụ tùng), `food_beverage` (thực phẩm/thức uống), `linen` (đồ vải luân chuyển) — đây là hàng thực sự cần theo dõi nhập/xuất/tồn qua thời gian, không phải đếm định kỳ.

**Migration tiếp theo**: `0038` (mới nhất hiện có: `0037_room_pricing.sql`).

## 1. Mục tiêu

1. Sổ cái giao dịch kho dùng chung cho 4 nhóm quản lý còn lại — nhập/xuất/chuyển/điều chỉnh, tồn luôn tính từ tổng giao dịch (không lưu cache, không sửa trực tiếp).
2. Cơ chế chống xuất âm kể cả khi 2 request ghi đồng thời (race condition).
3. Đồ vải luân chuyển: theo dõi 4 trạng thái (sạch/cấp dùng/bẩn/đang giặt) mà không làm giảm tổng đang quản lý khi chuyển trạng thái nội bộ.
4. Thực phẩm/thức uống: lô hàng tuỳ chọn, hạn dùng, gợi ý FEFO.
5. Quy đổi đơn vị mua (thùng/hộp) → đơn vị xuất (chai/gói) mà sổ cái luôn thống nhất 1 đơn vị.
6. 1 trang quản lý kho mới, gộp tồn kho + ghi phiếu + đồ vải + lô thực phẩm + báo cáo lọc-từ-chi-tiết.

## 2. Không làm trong giai đoạn này (Non-goals)

- **Không** tạo bản ghi cho `infrastructure`/`individual_device`/`device_set`/`durable_goods` — thuộc phạm vi Giai đoạn 3a/3b đã xong, xem "Ranh giới" ở §0.
- **Không** seed bất kỳ danh mục ví dụ hay tồn đầu kỳ nào — admin tự thêm danh mục qua trang "Danh mục & vị trí" (Giai đoạn 2) đã có, rồi ghi phiếu `opening` khi sẵn sàng.
- **Không** xây luồng báo hỏng/sửa chữa/thay mới, không xây lịch kiểm kê 3 tháng tự động — đó là Giai đoạn 5/6.
- **Không** đổi bảng `assets`/`asset_source_rows`/`asset_categories`'s cấu trúc cốt lõi — chỉ thêm 2 cột tuỳ chọn (`purchase_unit`/`purchase_unit_factor`) vào `asset_categories`.
- **Không** xây định mức món ăn, tự trừ nguyên liệu theo công thức, hay kế toán giá thành.
- **Không** xây đồng bộ ngoại tuyến (mạng ổn định, theo xác nhận nghiệp vụ).
- **Không** ép `movement_type` hợp lệ theo `management_type` bằng CHECK constraint ở tầng DB — giao diện chỉ hiển thị lựa chọn hợp lý theo danh mục đã chọn, server chấp nhận toàn bộ enum (tránh cứng hoá quá mức khi nghiệp vụ có thể phát sinh case biên).

## 3. Kiến trúc dữ liệu

### 3.1 `asset_categories.purchase_unit` / `.purchase_unit_factor` (2 cột mới)

```sql
ALTER TABLE asset_categories ADD COLUMN purchase_unit TEXT;
ALTER TABLE asset_categories ADD COLUMN purchase_unit_factor REAL;
```

Cả 2 nullable, độc lập. Khi cả 2 có giá trị (VD `purchase_unit='thùng'`, `purchase_unit_factor=24`), form "Ghi phiếu nhập mua" cho phép nhập theo `purchase_unit`, tự nhân ra `default_unit` (đã có từ Giai đoạn 2) trước khi ghi vào sổ cái. Sổ cái **luôn** lưu theo `default_unit` — không bao giờ trộn 2 đơn vị trong cùng 1 cột số lượng.

### 3.2 `asset_inventory_food_lots` (bảng mới)

```sql
CREATE TABLE asset_inventory_food_lots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category_id INTEGER NOT NULL REFERENCES asset_categories(id),
  location_id INTEGER NOT NULL REFERENCES asset_locations(id),
  received_date TEXT,
  expiry_date TEXT,
  note TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_asset_inventory_food_lots_category ON asset_inventory_food_lots(category_id, location_id);
CREATE INDEX idx_asset_inventory_food_lots_expiry ON asset_inventory_food_lots(expiry_date);
```

Tuỳ chọn — chỉ dùng cho mặt hàng thực phẩm cần theo dõi lô/hạn dùng. `received_date`/`expiry_date` đều `NULL` được (chưa biết, không suy đoán từ tên mặt hàng). Không có `updated_at`/`PATCH` — sai thông tin lô thì tạo lô mới, lô cũ để nguyên (không có giao dịch nào thì tự nhiên không hiển thị tồn, không cần xoá).

### 3.3 `asset_inventory_transactions` (bảng mới — sổ cái chính)

```sql
CREATE TABLE asset_inventory_transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category_id INTEGER NOT NULL REFERENCES asset_categories(id),
  location_id INTEGER NOT NULL REFERENCES asset_locations(id),
  lot_id INTEGER REFERENCES asset_inventory_food_lots(id),
  movement_type TEXT NOT NULL CHECK (movement_type IN (
    'opening', 'purchase', 'consume', 'serve', 'repair_use', 'repair_return',
    'issue', 'return', 'transfer_out', 'transfer_in',
    'damage', 'loss', 'expired', 'adjustment',
    'soil', 'send_wash', 'return_out_of_scope'
  )),
  linen_status TEXT CHECK (linen_status IN ('sach', 'cap_dung', 'ban', 'dang_giat') OR linen_status IS NULL),
  quantity_delta REAL NOT NULL,
  unit TEXT NOT NULL,
  reference_type TEXT,
  reference_id INTEGER,
  recipient TEXT,
  reason TEXT,
  note TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  voided_by TEXT,
  voided_at TEXT
);
CREATE INDEX idx_asset_inventory_transactions_stock ON asset_inventory_transactions(category_id, location_id, voided_at);
CREATE INDEX idx_asset_inventory_transactions_lot ON asset_inventory_transactions(lot_id, voided_at);
CREATE INDEX idx_asset_inventory_transactions_date ON asset_inventory_transactions(created_at);
```

**Nguyên tắc cốt lõi**: tồn không bao giờ lưu cache — luôn `SUM(quantity_delta) WHERE category_id=? AND location_id=? AND voided_at IS NULL` (thêm `AND lot_id=?` khi tính riêng cho 1 lô). `quantity_delta` là `REAL` để thực phẩm nhận số thập phân (kg). `unit` chụp lại `default_unit` tại thời điểm ghi (phòng khi danh mục đổi đơn vị sau).

**Sai thì void, không sửa/xoá** — `voided_by`/`voided_at`, đúng quy ước void-not-delete xuyên suốt dự án (giống `finance_transactions`/`booking_service_items`/`booking_deposits`).

**Chuyển kho** (`transfer_out`/`transfer_in`) luôn ghi thành cặp 2 dòng trong 1 `env.DB.batch()` — không có "chuyển kho" 1 dòng lơ lửng.

**Đồ vải luân chuyển** (`linen_status`, nullable — `NULL` cho mọi giao dịch không phải đồ vải):
- Mỗi lần chuyển trạng thái ghi **2 dòng cùng lúc**: 1 dòng trừ ở trạng thái cũ, 1 dòng cộng ở trạng thái mới, cùng `category_id`/`location_id`. Nhờ vậy tổng đang quản lý (SUM gộp cả 4 trạng thái) tự động không đổi khi chuyển trạng thái nội bộ.
- `issue` = sạch → cấp dùng (cấp phát cho phòng/khách).
- `soil` = cấp dùng → bẩn.
- `send_wash` = bẩn → đang giặt.
- `return` = đang giặt → sạch (khép vòng, vẫn tính trong tổng).
- `return_out_of_scope` = rời khỏi tổng đang quản lý hẳn (trả lại nhà cung cấp, khác `damage`/`loss` là mất/hỏng) — chỉ có 1 dòng trừ, không có dòng cộng bù, nên tổng thực sự giảm.
- `damage`/`loss` áp dụng chung cho mọi nhóm (không riêng đồ vải) — trừ thẳng ở trạng thái/vị trí hiện tại, không có dòng cộng bù.

**Thực phẩm/thức uống** (`lot_id`, nullable):
- Có lô: giao dịch trỏ vào `lot_id`, tồn riêng của lô = `SUM(quantity_delta) WHERE lot_id=?`.
- Không có lô: giao dịch trỏ thẳng `category_id`+`location_id` như hàng thường.
- `expired` dùng khi lô hết hạn phải huỷ, kèm `reason`.
- Tủ đông/tủ mát: **không** phải khái niệm mới — chỉ là 2 dòng `asset_locations` (`location_type='warehouse'`) riêng biệt (VD "TP - Tủ đông", "TP - Tủ mát"), tạo qua trang cấu hình vị trí đã có.

**`reference_type`/`reference_id`**: text tự do, **không** ràng buộc `CHECK` — nguồn tham chiếu sẽ mở rộng dần (đơn order ăn uống, công việc sửa chữa ở Giai đoạn 5), ép enum cứng bây giờ sẽ phải sửa lại sau.

### 3.4 Chống xuất âm khi ghi đồng thời (race-condition guard)

Điểm kỹ thuật quan trọng nhất của giai đoạn này. Một câu `SELECT` tính tồn rồi `INSERT` riêng biệt (2 bước) có thể bị đua: 2 request cùng xuất, cả 2 đọc tồn cũ đủ, cả 2 ghi thành công, tổng thành âm. Giải quyết bằng **1 câu lệnh SQL nguyên tử duy nhất**:

```sql
INSERT INTO asset_inventory_transactions (
  category_id, location_id, lot_id, movement_type, linen_status,
  quantity_delta, unit, reference_type, reference_id, recipient, reason, note,
  created_by, created_at
)
SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
WHERE (
  SELECT COALESCE(SUM(quantity_delta), 0) FROM asset_inventory_transactions
  WHERE category_id = ? AND location_id = ?
    AND (? IS NULL OR lot_id = ?)
    AND voided_at IS NULL
) + ? >= 0
```

(2 tham số cuối của điều kiện `lot_id` lặp lại giá trị `lot_id` truyền vào để so sánh `NULL`-an toàn; tham số cuối cùng là chính `quantity_delta` sắp ghi.) Server kiểm `result.meta.changes`: `0` = tồn không đủ, trả 400 "Không đủ tồn kho, vui lòng tải lại"; `1` = ghi thành công. SQLite chạy trọn 1 câu lệnh (kể cả subquery) như 1 đơn vị nguyên tử, nên 2 request xuất đồng thời sẽ tuần tự hoá đúng.

**Chỉ áp dụng guard này cho dòng có `quantity_delta < 0`** — dòng cộng (`quantity_delta >= 0`, ví dụ `purchase`, hoặc vế "cộng" của 1 cặp chuyển trạng thái/chuyển kho) ghi thẳng bằng `INSERT` thường, không cần điều kiện.

## 4. API contract

Tất cả theo đúng pattern `requireAuth(request, env, roles)` đã dùng xuyên suốt dự án.

- `GET /api/asset-inventory-stock` — roles `admin, manager, reception, observer`. Query `?categoryId=`, `?locationId=`, `?managementType=`. Trả tồn hiện tại nhóm theo `(category_id, location_id)`, đồ vải kèm breakdown 4 trạng thái, tính live không cache.
- `GET /api/asset-inventory-transactions` — roles `admin, manager, reception, observer`. Query `?categoryId=`, `?locationId=`, `?movementType=`, `?from=`, `?to=`. Sắp `created_at DESC`.
- `POST /api/asset-inventory-transactions` — roles `admin, manager, reception`. 3 hình dạng body, phân biệt bởi `movementType` — mỗi giá trị trong 17 giá trị của enum chỉ thuộc **đúng 1** trong 3 hình dạng dưới đây, không lẫn:
  - **Giao dịch đơn** — `movementType` ∈ `{opening, purchase, consume, serve, repair_use, repair_return, damage, loss, expired, adjustment, return_out_of_scope}` (11 giá trị — bao gồm cả `return_out_of_scope`, vì đây là 1 dòng trừ đơn lẻ không có dòng cộng bù, khác với `return` dùng cho khép vòng đồ vải). Body: `{categoryId, locationId, lotId?, movementType, quantity, referenceType?, referenceId?, recipient?, reason?, note?}` — `quantity` luôn dương; server tự suy dấu trước khi ghi `quantity_delta`: `opening`/`purchase`/`repair_return` → dương; `consume`/`serve`/`repair_use`/`damage`/`loss`/`expired`/`return_out_of_scope` → âm; `adjustment` giữ nguyên dấu client gửi (điều chỉnh có thể tăng hoặc giảm, xem §5's field "tăng/giảm" trên form).
  - **Chuyển kho** — `movementType` ngầm định là cặp `{transfer_out, transfer_in}` (2 giá trị), client không truyền `movementType` mà gọi action riêng: `{action:'transfer', categoryId, fromLocationId, toLocationId, quantity, note?}` — server ghi cặp `transfer_out`/`transfer_in` trong 1 `env.DB.batch()`, guard áp cho dòng `transfer_out`.
  - **Chuyển trạng thái đồ vải** — `movementType` ngầm định 1 trong cặp `{issue, soil, send_wash, return}` (4 giá trị, luôn ghi thành cặp trừ/cộng, không bao giờ đứng đơn lẻ): `{action:'linenTransition', categoryId, locationId, fromStatus, toStatus, quantity, note?}` — server tự suy `movementType` từ cặp `(fromStatus, toStatus)` (`sach→cap_dung`=`issue`, `cap_dung→ban`=`soil`, `ban→dang_giat`=`send_wash`, `dang_giat→sach`=`return`; cặp khác 400), ghi 2 dòng trong 1 batch, guard áp cho dòng trừ.
  - 400 nếu tồn không đủ (theo guard §3.4), 400 nếu danh mục không thuộc 1 trong 4 `management_type` được phục vụ ở giai đoạn này, 404 nếu `categoryId`/`locationId`/`lotId` không tồn tại, 400 nếu `movementType` không khớp hình dạng body đang gửi.
- `GET /api/asset-inventory-food-lots` — roles `admin, manager, reception, observer`. Query `?categoryId=`, `?locationId=`, `?expiringWithinDays=`. Sắp `expiry_date ASC` (lô chưa có hạn dùng xếp cuối) — phục vụ gợi ý FEFO và báo cáo "sắp hết hạn".
- `POST /api/asset-inventory-food-lots` — role `admin` only. Body `{categoryId, locationId, receivedDate?, expiryDate?, note?}`.

## 5. Client

### 5.1 `admin/asset-inventory-stock.html`/`.js` (mới) — "Kho"

Thêm vào nhóm nav "Tài sản & Kho" đã có (không tạo nhóm mới), đăng ký `_redirects` theo đúng mẫu 3 dòng role-prefix như các trang khác trong nhóm.

- **Bộ lọc trên cùng**: nhóm quản lý (chỉ 4 lựa chọn: vật tư/phụ tùng/thực phẩm/đồ vải), vị trí kho, ô tìm nhanh.
- **Bảng tồn kho**: mỗi dòng = 1 (danh mục × vị trí), tồn hiện tại + đơn vị; đồ vải hiện thêm 4 cột trạng thái ngay trong dòng; bấm vào mở lịch sử phiếu của dòng đó (phân trang client-side 10/trang, đúng kỹ thuật đã dùng ở lịch sử đặt phòng và Giai đoạn 3b).
- **Nút "Ghi phiếu"** (admin/manager/reception): form chọn loại giao dịch trước, sau đó hiện đúng trường cần thiết — chuyển kho hỏi thêm kho đích; đồ vải hỏi trạng thái đích; thực phẩm có lô hỏi chọn lô (dropdown sắp theo hạn dùng, lô gần hết hạn nhất lên đầu); danh mục có `purchase_unit` hiện thêm lựa chọn "nhập theo &lt;purchase_unit&gt;" tự quy đổi.
- **Khối "Lô thực phẩm"**: hiện khi lọc theo nhóm thực phẩm — danh sách lô kèm hạn dùng, nút "Nhập lô mới" (admin only). View lọc sẵn "Sắp hết hạn" (hạn dùng trong N ngày tới).
- Vai trò: `admin/manager/reception` thấy nút Ghi phiếu; chỉ `admin` thấy nút Nhập lô mới; `observer` chỉ xem toàn bộ.
- **Báo cáo**: dùng ngay bộ lọc trên cùng trang — không tách trang báo cáo riêng, tổng hợp từ chi tiết.

## 6. Audit log

**Không** đăng ký action_type mới — đúng tiền lệ Giai đoạn 3b (khi đó chỉ `asset_delete`/`asset_inventory_adjustment` được đăng ký, việc tạo/sửa đợt kiểm kê thì không). Mỗi dòng sổ cái (`created_by`/`created_at`/`voided_by`/`voided_at`) đã là lịch sử đầy đủ.

## 7. Testing

- **Migration test**: đúng schema cả 3 migration, đúng CHECK constraint (`movement_type` 17 giá trị, `linen_status` 4 giá trị hoặc NULL), FK không lỗi.
- **API test**:
  - Chặn xuất âm — kể cả khi 2 request ghi đồng thời (mô phỏng bằng 2 lời gọi `Promise.all` cùng lúc, xác nhận chỉ 1 thành công, tổng cuối cùng không âm).
  - Chuyển trạng thái đồ vải: tổng gộp 4 trạng thái không đổi trước/sau; từng trạng thái riêng đổi đúng.
  - Chuyển kho: đúng cặp 2 dòng, tồn kho nguồn giảm/kho đích tăng đúng số.
  - Quy đổi thùng→chai: `POST` với `purchase_unit`, xác nhận `quantity_delta` ghi bằng `default_unit` đã nhân đúng hệ số.
  - Lô: `GET food-lots` sắp đúng theo hạn dùng tăng dần, lô chưa có hạn dùng xếp cuối.
  - Void: giao dịch bị void không còn tính vào `SUM`, không xoá cứng dòng.
  - Role-gating: `reception` ghi được giao dịch nhưng không tạo được lô; `observer` chỉ đọc.
  - 400 khi `categoryId` thuộc 1 trong 4 `management_type` ngoài phạm vi giai đoạn này (nếu server chọn chặn — xem quyết định triển khai ở plan).
- **E2e (repo ngoài)**: trang "Kho" hiển thị đúng theo role, ghi phiếu các loại (nhập/xuất/chuyển/đồ vải) qua UI, khối lô thực phẩm hiển thị đúng gợi ý FEFO.

## 8. Bàn giao cho Giai đoạn 5

Giai đoạn 5 ("Công việc, lịch kiểm kê 3 tháng, báo hỏng và sửa chữa") sẽ dùng `reference_type='work_order'`/`reference_id` trên `asset_inventory_transactions` để gắn vật tư/phụ tùng xuất dùng với 1 công việc sửa chữa cụ thể — bảng công việc chưa tồn tại, giai đoạn này chỉ đảm bảo cột `reference_type`/`reference_id` đã sẵn sàng nhận giá trị đó mà không cần migration thêm.
