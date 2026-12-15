# Kết quả thí nghiệm FleetCast

## E1 · Byte ra từ kho gốc và byte giữa các phòng khi số máy tăng

| mode | machines | origin_copies | expected_origin_copies | cross_room_copies | expected_cross_room_copies | finish_s |
|---|---|---|---|---|---|---|
| direct | 12 | 12 | 12 | 0 | 0 | 4.11 |
| flat | 12 | 5.59 | >=1 | 4.37 | 4.3 | 2.46 |
| fleetcast | 12 | 3 | 3 | 0 | 0 | 1.6 |
| direct | 24 | 24 | 24 | 0 | 0 | 7.65 |
| flat | 24 | 10.5 | >=1 | 9.33 | 9 | 4.45 |
| fleetcast | 24 | 3 | 3 | 0 | 0 | 2.78 |
| direct | 48 | 48 | 48 | 0 | 0 | 15 |
| flat | 48 | 20.2 | >=1 | 18.9 | 18.5 | 8.76 |
| fleetcast | 48 | 3 | 3 | 0 | 0 | 4.8 |

Ước lượng: tải thẳng = n bản từ kho gốc, 0 giữa phòng; FleetCast = 3 bản từ kho gốc (1/phòng), 0 giữa phòng; P2P phẳng = ít nhất 1 bản từ kho gốc, và nếu chọn nguồn đều thì khoảng 2/3 × (n − bản từ kho gốc) bản đi giữa phòng. `cross_room_copies` chỉ tính khối dữ liệu; `cross_room_all_bytes` gồm cả tin điều khiển.

![E1](e1_cross_room.svg)
![E1](e1_origin_egress.svg)

_60.1 s, full_

## E2 · Thời gian cả đội xong (CDF), có và không giới hạn đường giữa phòng

| mode | room_link_mibps | p50_s | max_s | max_s_spec_scale | origin_copies | cross_room_copies | formula_s |
|---|---|---|---|---|---|---|---|
| direct | 0 | 49.6 | 50.5 | 1617 | 30 | 0 | 24 |
| flat | 0 | 11.6 | 12.3 | 394 | 4.99 | 17.3 | 1.5 |
| fleetcast | 0 | 10.1 | 10.2 | 328 | 3 | 0 | 2.4 |
| flat | 5 | 12.4 | 12.7 | 407 | 4.91 | 10.6 | 1.5 |
| fleetcast | 5 | 10.3 | 10.5 | 335 | 3 | 0 | 2.4 |

`formula_s`: tải thẳng = N·S/R_o; P2P = max(S/R_o, N·S/(R_o + N·R_p)); FleetCast = max(3S/R_o, cận P2P) vì kho gốc gửi 1 bản cho mỗi phòng; P2P phẳng có giới hạn đường giữa phòng R_x = max(cận P2P, 3S/(R_o + 3R_x)). Các số đều là cận dưới, trừ tải thẳng.

![E2](e2_cross_room.svg)
![E2](e2_fleet_finish_cdf.svg)
![E2](e2_room_link_cdf.svg)

_100.1 s, full_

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

_14.1 s, full_

## E4 · Chịu lỗi giữa lúc phát

| fault | release_s | recovery_s | one_room_leader | stuck_in_trial_while_blocked | invariants_ok |
|---|---|---|---|---|---|
| không lỗi | 3.92 | 0 |  |  | True |
| giết leader Raft | 4.65 | 0.301 |  |  | True |
| giết trưởng nhóm B | 4.36 | 0.304 | True |  | True |
| cắt đôi nhóm A | 3.23 | 0 | True |  | True |
| cô lập trưởng nhóm A | 4.18 | 0.461 | True |  | True |
| chặn mạng giám khảo 3 s | 4.18 | 0.873 |  | True | True |

![E4](e4_faults.svg)

_36.7 s, full_

## E5 · Đổi đồng loạt qua cổng, giết leader giữa 2PC

| replies | failed_requests | v1_replies | v2_replies | mixed_backward_per_gateway | mixed_backward_global | v2_before_commit | pin_mismatches_blocked | raft_leader_killed | killed_term | commit_term | finished_by_new_leader | kill_s | commit_s | invariants_ok |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 359 | 0 | 322 | 37 | 0 | 0 | 0 | 0 | origin-3 | 1 | 2 | True | 3.85 | 4.31 | True |

![E5](e5_switch.svg)

_7.4 s, full_

## E6 · Thu hồi và máy vắng mặt

| verdict | reason | judge | v3_user_replies | v3_shadow_replies | revoked_s | spread_to_all_live_s | c2_v3_only_chunks_before_off | c2_v3_only_chunks_after | c2_catchup_s | invariants_ok |
|---|---|---|---|---|---|---|---|---|---|---|
| fail | 0/20 câu đạt (ngưỡng 80%); trượt điều kiện bắt buộc (price-basic: văn bản hỏng, sai giá, price-pro: văn bản hỏng, sai giá, price-team: văn bản hỏng, sai giá). | hard_checks | 0 | 0 | 1.88 | 0 | 18 | 0 | 0.031 | True |


_4.8 s, full_

## E7 · Bộ kiểm tra với lỗi cài sẵn

| bug | enabled | expected_invariant | caught | all_ok | violations |
|---|---|---|---|---|---|
| (none) full story v1→v2→v3 | False | all | False | True |  |
| no_term_check | False | I6 | False | True |  |
| no_term_check | True | I6 | True | False | B1 followed room leader B2 from Raft index 2 after index 3 / B1 followed B2 but Raft index 2 assigned A3 |
| no_rehash | False | I2 | False | True |  |
| no_rehash | True | I2 | True | False | A1 stored chunk 6b87e4321621 whose bytes hash to e41277eda8b5 / A1 stored chunk b4d73821dcc2 whose bytes hash to 88329eb5542b / A1 stored chunk 1610865ff3a5 whose bytes hash to 9546221f9a69 |
| allow_downgrade | False | I1 | False | True |  |
| allow_downgrade | True | I1 | True | False | B1 went from v2 to v1 at Raft index 10 (previous switch at 15) / B1 went from v1 to v2 at Raft index 15 (previous switch at 15) |
| ignore_death_cert | False | I3 | False | True |  |
| ignore_death_cert | True | I3 | True | False | A1 still holds 2 chunks only used by revoked v3 / A2 still holds 2 chunks only used by revoked v3 / A3 still holds 2 chunks only used by revoked v3 |
| skip_approval | False | I5 | False | True |  |
| skip_approval | True | I5 | True | False | readiness barrier for v2 started at Raft index 12 without an approval before it |


_33.0 s, full_

## E8 · Chọn nguồn khi một máy bỗng chậm

| selector | runs | finish_s | finish_s_min | finish_s_max | share_from_slow |
|---|---|---|---|---|---|
| Ngẫu nhiên | 3 | 20 | 16.7 | 21.8 | 0.0089 |
| Ít tải nhất | 3 | 13.5 | 12.3 | 14.6 | 0.0041 |
| Trọng số cố định | 3 | 13.4 | 12.5 | 13.9 | 0.006 |
| Bandit | 3 | 13.1 | 12.3 | 13.9 | 0.0068 |

![E8](e8_finish.svg)
![E8](e8_share.svg)

_189.8 s, full_

## E9 · Độ chính xác của giám khảo trên bộ câu hỏi cố định

Giám khảo `rules`: đúng 19/20 bản (lọt 0, đánh trượt oan 1).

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
