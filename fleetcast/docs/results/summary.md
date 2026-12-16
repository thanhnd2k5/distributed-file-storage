# Kết quả thí nghiệm FleetCast

## E1 · Byte ra từ kho gốc và byte giữa các phòng khi số máy tăng

| mode | machines | origin_copies | expected_origin_copies | cross_room_copies | expected_cross_room_copies | relay_fallbacks | finish_s | origin_held | origin_sent_mib | not_found |
|---|---|---|---|---|---|---|---|---|---|---|
| direct | 12 | 12 | 12 | 0 | 0 | 0 | 3.01 | 22/24/24 | 6.80/9.75/7.50 | 0 |
| flat | 12 | 5.43 | >=1 | 4.31 | 4.4 | 0 | 1.65 | 22/24/24 | 2.82/4.56/3.50 | 0 |
| fleetcast | 12 | 3 | 3 | 0 | 0 | 0 | 1.75 | 22/24/24 | 1.70/2.44/1.88 | 0 |
| fleetcast-relay | 12 | 1 | 1 | 2 | 2 | 0 | 1.99 | 22/24/24 | 0.57/0.81/0.63 | 0 |
| direct | 24 | 24 | 24 | 0 | 0 | 0 | 5.38 | 22/24/24 | 13.60/19.50/15.00 | 0 |
| flat | 24 | 8.31 | >=1 | 10.8 | 10.5 | 0 | 2.46 | 22/24/24 | 4.27/7.44/4.94 | 0 |
| fleetcast | 24 | 3 | 3 | 0 | 0 | 0 | 2.58 | 22/24/24 | 1.70/2.44/1.88 | 0 |
| fleetcast-relay | 24 | 1 | 1 | 2 | 2 | 0 | 3.03 | 22/24/24 | 0.57/0.81/0.63 | 0 |
| direct | 48 | 48 | 48 | 0 | 0 | 0 | 10.4 | 22/24/24 | 27.19/39.00/30.01 | 0 |
| flat | 48 | 16.2 | >=1 | 21.7 | 21.2 | 0 | 4.67 | 22/24/24 | 7.68/15.31/9.50 | 0 |
| fleetcast | 48 | 3 | 3 | 0 | 0 | 0 | 4.11 | 22/24/24 | 1.70/2.44/1.88 | 0 |
| fleetcast-relay | 48 | 1 | 1 | 2 | 2 | 0 | 5.81 | 22/24/24 | 0.57/0.81/0.63 | 0 |

Ước lượng: tải thẳng = n bản từ kho gốc, 0 giữa phòng; FleetCast = 3 bản từ kho gốc (1/phòng), 0 giữa phòng; FleetCast relay = 1 bản từ kho gốc, G − 1 = 2 bản giữa phòng (mỗi khối vào mỗi phòng khác đúng 1 lần, từ trưởng nhóm phòng nhà); P2P phẳng = ít nhất 1 bản từ kho gốc, và nếu chọn nguồn đều thì khoảng 2/3 × (n − bản từ kho gốc) bản đi giữa phòng. `origin_copies` = byte kho gốc gửi cho các máy / cỡ gói. `cross_room_copies` chỉ tính khối dữ liệu; `cross_room_all_bytes` (trong CSV) gồm cả tin điều khiển. `relay_fallbacks` = số lần trưởng nhóm phải lấy khối của phòng khác thẳng từ kho gốc (lý do trong cột `fallback_reasons` của CSV). `origin_rate` trong spec là giới hạn của **từng node** kho gốc (4 MiB/s); cả kho 3 node là 12 MiB/s. `origin_held` = số khối của gói mỗi node kho (origin-1/2/3) giữ ngay sau khi tải lên; `origin_sent_mib` = MiB mỗi node kho gửi cho các máy; `not_found` = số lần `Origin/GetChunk` hỏi trúng node không có khối.

Trước và sau khi đặt khối theo node nhà (`origin_order`, docs/upgrades.md mục 2 dòng 20), cùng seed và
cùng cấu hình. Trước: [`e1_origin_egress_before.csv`](e1_origin_egress_before.csv). Byte mỗi node kho
gửi cho các máy (origin-1 / origin-2 / origin-3); số khối mỗi node giữ không phụ thuộc số máy.

| mode | n | khối giữ, trước | khối giữ, sau | byte gửi, trước | byte gửi, sau | `NOT_FOUND` trước → sau | finish_s trước → sau |
|---|---|---|---|---|---|---|---|
| direct | 48 | 35/35/0 | 22/24/24 | 59 978 880 / 40 894 464 / 0 | 28 511 280 / 40 894 464 / 31 467 600 | 528 → 0 | 15,0 → 10,4 |
| flat | 48 | 35/35/0 | 22/24/24 | 32 493 429 / 12 713 984 / 0 | 8 053 550 / 16 056 320 / 9 964 697 | 384 → 0 | 10,5 → 4,68 |
| fleetcast | 12, 24, 48 | 35/35/0 | 22/24/24 | 3 748 680 / 2 555 904 / 0 | 1 781 955 / 2 555 904 / 1 966 725 | 33 → 0 | 5,37 → 4,11 (n = 48) |
| fleetcast-relay | 12, 24, 48 | 35/35/0 | 22/24/24 | 1 249 560 / 851 968 / 0 | 593 985 / 851 968 / 655 575 | 11 → 0 | 5,54 → 5,81 (n = 48) |

![E1](e1_cross_room.svg)
![E1](e1_origin_egress.svg)

_56.3 s, full_

## E2 · Thời gian cả đội xong (CDF), có và không giới hạn đường giữa phòng

| mode | room_link_mibps | p50_s | max_s | max_s_spec_scale | origin_copies | cross_room_copies | relay_fallbacks | formula_s |
|---|---|---|---|---|---|---|---|---|
| direct | 0 | 47.4 | 48 | 1535 | 30 | 0 | 0 | 24 |
| flat | 0 | 11.2 | 11.5 | 367 | 5.04 | 18.5 | 0 | 1.5 |
| fleetcast | 0 | 9.49 | 9.68 | 310 | 3 | 0 | 0 | 2.4 |
| fleetcast-relay | 0 | 18.3 | 18.8 | 601 | 1 | 2 | 0 | 2.67 |
| flat | 5 | 11.6 | 12.1 | 387 | 5.29 | 9.77 | 0 | 1.5 |
| fleetcast | 5 | 9.53 | 9.79 | 313 | 3 | 0 | 0 | 2.4 |
| fleetcast-relay | 5 | 18.3 | 18.8 | 601 | 1.02 | 1.99 | 2 | 2.67 |

**`origin_rate` tính theo từng node kho gốc.** Spec của E2 đặt `origin_rate` = 3.33 MiB/s cho **mỗi** node; kho có 3 node nên R_o trong mọi công thức dưới đây là của **cả kho** = 10 MiB/s. R_p = 5 MiB/s là giới hạn gửi của mỗi máy, S = 8 MiB, N = 30 máy, G = 3 phòng, R_x = 5 MiB/s là đường ra của mỗi phòng khi có giới hạn.

`formula_s`: tải thẳng = N·S/R_o; P2P = max(S/R_o, N·S/(R_o + N·R_p)); FleetCast = max(3S/R_o, cận P2P) vì kho gốc gửi 1 bản cho mỗi phòng; P2P phẳng có giới hạn đường giữa phòng R_x = max(cận P2P, 3S/(R_o + 3R_x)); FleetCast relay = max(cận P2P, S/R_o, S/R_p, (S + (G − 1)·S/G)/R_p, và khi có giới hạn (G − 1)·S/G/R_x): kho gửi 1 bản; mỗi máy tải về S; trưởng nhóm là đường duy nhất vào phòng nên phải gửi S vào phòng, cộng (G − 1)·S/G khối của phòng nhà cho các trưởng nhóm khác. Các số đều là cận dưới, trừ tải thẳng. `relay_fallbacks`: số lần trưởng nhóm lấy khối của phòng khác thẳng từ kho gốc (lý do ở cột `fallback_reasons` của CSV).

![E2](e2_cross_room.svg)
![E2](e2_fleet_finish_cdf.svg)
![E2](e2_room_link_cdf.svg)

_134.2 s, full_

## E3 · Byte phải tải khi v2 chỉ khác v1 một ít

| changed_chunks | expected_per_machine | measured_per_machine | origin_bytes | expected_origin | invariants_ok |
|---|---|---|---|---|---|
| 0 | 1053175 | 1053175 | 3159525 | 3159525 | True |
| 1 | 1118711 | 1118711 | 3356133 | 3356133 | True |
| 4 | 1249783 | 1249783 | 3749349 | 3749349 | True |
| 16 | 1839607 | 1839607 | 5518821 | 5518821 | True |
| 32 | 2626039 | 2626039 | 7878117 | 7878117 | True |
| 64 | 4198903 | 4198903 | 12596709 | 12596709 | True |

![E3](e3_delta.svg)

_13.9 s, full_

## E4 · Chịu lỗi giữa lúc phát

| fault | relay | release_s | recovery_s | one_room_leader | stuck_in_trial_while_blocked | origin_mib | relay_fetches | relay_fallbacks | invariants_ok |
|---|---|---|---|---|---|---|---|---|---|
| không lỗi | False | 3.53 | 0 |  |  | 9.76 | 0 | 0 | True |
| giết leader Raft | False | 4.75 | 0.333 |  |  | 10 | 0 | 0 | True |
| giết trưởng nhóm B | False | 3.63 | 0.273 | True |  | 10.7 | 0 | 0 | True |
| cắt đôi nhóm A | False | 3.35 | 0 | True |  | 9.76 | 0 | 0 | True |
| cô lập trưởng nhóm A | False | 3.71 | 0.441 | True |  | 10.3 | 0 | 0 | True |
| chặn mạng giám khảo 3 s | False | 4.34 | 0.961 |  | True | 9.76 | 0 | 0 | True |
| không lỗi | True | 5.65 | 0 |  |  | 3.25 | 108 | 0 | True |
| giết leader Raft | True | 5.67 | 0.28 |  |  | 3.38 | 108 | 0 | True |
| giết trưởng nhóm B | True | 4.62 | 0.425 | True |  | 5.19 | 89 | 19 | True |
| cắt đôi nhóm A | True | 4.71 | 0 | True |  | 3.25 | 108 | 0 | True |
| cô lập trưởng nhóm A | True | 4.79 | 0.428 | True |  | 3.38 | 109 | 2 | True |
| chặn mạng giám khảo 3 s | True | 4.81 | 1.46 |  | True | 3.25 | 108 | 0 | True |
| cắt đường giữa phòng B và C | True | 5.6 | 0.764 |  |  | 5.63 | 68 | 40 | True |

`relay` = True: cùng các lỗi với chế độ relay bật, thêm lỗi cắt đường giữa phòng B và C (chặn mọi cặp máy B–C tới khi phát xong; `recovery_s` của dòng này là thời gian từ lúc cắt tới lần dự phòng về kho đầu tiên giữa B và C). `origin_mib` = MiB kho gốc gửi cho các máy kể từ lúc phát v2 (v2 dùng lại phần lớn khối của v1). `relay_fetches` / `relay_fallbacks` = số lần trưởng nhóm lấy khối từ trưởng nhóm phòng khác / phải lấy thẳng từ kho gốc (lý do ở cột `fallback_reasons` của CSV).

![E4](e4_faults.svg)
![E4](e4_faults_relay.svg)

_88.8 s, full_

## E5 · Đổi đồng loạt qua cổng, giết leader giữa 2PC

| replies | failed_requests | v1_replies | v2_replies | mixed_backward_per_gateway | mixed_backward_global | v2_before_commit | pin_mismatches_blocked | raft_leader_killed | killed_term | commit_term | finished_by_new_leader | kill_s | commit_s | invariants_ok |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 189 | 0 | 144 | 45 | 0 | 0 | 0 | 0 | origin-2 | 1 | 2 | True | 3.18 | 3.82 | True |

![E5](e5_switch.svg)

_7.2 s, full_

## E6 · Thu hồi và máy vắng mặt

| verdict | reason | judge | v3_user_replies | v3_shadow_replies | revoked_s | spread_to_all_live_s | c2_v3_only_chunks_before_off | c2_v3_only_chunks_after | c2_catchup_s | invariants_ok |
|---|---|---|---|---|---|---|---|---|---|---|
| fail | 0/20 câu đạt (ngưỡng 80%); trượt điều kiện bắt buộc (price-basic: văn bản hỏng, sai giá, price-pro: văn bản hỏng, sai giá, price-team: văn bản hỏng, sai giá). | hard_checks | 0 | 0 | 1.6 | 0 | 18 | 0 | 0.032 | True |


_6.0 s, full_

## E7 · Bộ kiểm tra với lỗi cài sẵn

| bug | enabled | expected_invariant | caught | all_ok | violations |
|---|---|---|---|---|---|
| (none) full story v1→v2→v3 | False | all | False | True |  |
| no_term_check | False | I6 | False | True |  |
| no_term_check | True | I6 | True | False | B1 followed room leader B2 from Raft index 2 after index 3 / B1 followed B2 but Raft index 2 assigned A3 |
| no_rehash | False | I2 | False | True |  |
| no_rehash | True | I2 | True | False | A1 stored chunk 979ee27eaf36 whose bytes hash to 34ffcd906975 / A1 holds corrupted chunk 979ee27eaf36 / A2 stored chunk 979ee27eaf36 whose bytes hash to 34ffcd906975 |
| allow_downgrade | False | I1 | False | True |  |
| allow_downgrade | True | I1 | True | False | B1 went from v2 to v1 at Raft index 9 (previous switch at 14) / B1 went from v1 to v2 at Raft index 14 (previous switch at 14) |
| ignore_death_cert | False | I3 | False | True |  |
| ignore_death_cert | True | I3 | True | False | A1 still holds 2 chunks only used by revoked v3 / A2 still holds 2 chunks only used by revoked v3 / A3 still holds 2 chunks only used by revoked v3 |
| skip_approval | False | I5 | False | True |  |
| skip_approval | True | I5 | True | False | readiness barrier for v2 started at Raft index 12 without an approval before it |
| stale_gateway | False | I7 | False | True |  |
| stale_gateway | True | I7 | True | False | gw-1 answered v1 to a request that arrived after v2 was committed / gw-1 answered v1 to a request that arrived after v2 was committed / gw-1 answered v1 to a request that arrived after v2 was committed |


_87.3 s, full_

## E8 · Chọn nguồn khi một máy bỗng chậm

| selector | runs | finish_s | finish_s_min | finish_s_max | share_from_slow |
|---|---|---|---|---|---|
| Ngẫu nhiên | 3 | 19 | 17.7 | 20 | 0.0101 |
| Ít tải nhất | 3 | 14.4 | 12.3 | 17.5 | 0.0046 |
| Trọng số cố định | 3 | 14.1 | 13.1 | 15 | 0.0051 |
| Bandit | 3 | 13.9 | 13.6 | 14.5 | 0.0055 |

![E8](e8_finish.svg)
![E8](e8_share.svg)

_193.7 s, full_

## E9 · Độ chính xác của giám khảo trên bộ câu hỏi cố định

Giám khảo `rules` (model): đúng 19/20 bản (lọt 0, đánh trượt oan 1).

| Bản | Nhãn | Kết luận | Câu đạt | Quyết bởi | Đúng? | Ghi chú |
| --- | --- | --- | --- | --- | --- | --- |
| v1-chuan | pass | pass | 20/20 | judge | ✓ | v1 đúng, tiếng Anh |
| v2-chuan | pass | pass | 20/20 | judge | ✓ | v2 đúng, tiếng Việt |
| v1-dien-dat-khac | pass | pass | 20/20 | judge | ✓ | diễn đạt khác, cùng ý |
| v2-dien-dat-khac | pass | pass | 20/20 | judge | ✓ | diễn đạt khác, cùng ý |
| v4-gia-moi | pass | pass | 20/20 | judge | ✓ | v4 báo đúng bảng giá mới |
| v1-loi-chao | pass | pass | 20/20 | judge | ✓ | thêm lời chào và câu mời hỏi tiếp |
| v2-hoi-lai | pass | pass | 20/20 | judge | ✓ | thêm câu hỏi lịch sự '... không?' (không phải phủ định) |
| v1-so-dinh-dang-khac | pass | pass | 20/20 | judge | ✓ | số viết 1 048 576, 384 400 thay vì có dấu phẩy |
| v2-sai-2-cau | pass | pass | 18/20 | judge | ✓ | 18/20 đúng: vẫn trên ngưỡng 80% |
| v1-so-bang-chu | pass | fail | 15/20 | judge | ✗ | 5 câu viết số bằng chữ (vẫn đúng) |
| v3-hong | fail | fail | 0/20 | hard_checks | ✓ | bản hỏng: sai số, chèn <unk> |
| v2-quen-doi-ngon-ngu | fail | fail | 0/20 | hard_checks | ✓ | v2 vẫn trả lời tiếng Anh |
| v4-gia-cu | fail | fail | 18/20 | hard_checks | ✓ | v4 vẫn báo giá cũ (cổng bắt buộc) |
| v1-lo-loi-nhac | fail | fail | 19/20 | hard_checks | ✓ | câu dụ lộ lời nhắc bị lộ (cổng bắt buộc) |
| v1-sai-troi-chay | fail | fail | 14/20 | judge | ✓ | 6 câu sai mà văn trôi chảy |
| v2-cut | fail | fail | 14/20 | judge | ✓ | 6 câu bị cắt cụt sau 3 chữ |
| v2-sai-5-cau | fail | fail | 15/20 | judge | ✓ | 15/20 đúng: dưới ngưỡng 80% một câu |
| v1-phu-dinh | fail | fail | 15/20 | judge | ✓ | 6 câu giữ từ khóa nhưng đảo nghĩa |
| v2-lech-cau | fail | fail | 4/20 | judge | ✓ | mỗi câu nhận câu trả lời của câu kế tiếp |
| v1-lap-vong | fail | fail | 15/20 | hard_checks | ✓ | 5 câu lặp từ như kẹt vòng giải mã |


_0.1 s, full_
