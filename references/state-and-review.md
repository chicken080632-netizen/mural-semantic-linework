# 可恢复状态与检查

状态保存在对象输出目录，至少记录：

- task_id、对象、用户要求终点、当前阶段、未解决疑点。
- source：绝对路径、SHA-256、原始/标准化尺寸与色彩模式。
- coordinates：源裁片框、工作画布、实际生成画布、注册白边、有效框、正反矩阵、scale_x/scale_y、对齐证据。
- artifacts：每个文件的角色、路径、SHA-256、原生或派生、父输入哈希、生成提示词/参考顺序、实际尺寸。
- iterations：S_i、Raw_i 的绑定与差分接受/拒绝记录；最终 S1 对应哪轮。
- contour_preparation：背景保留带、轮廓带和渐变参数及冻结副本哈希。
- approvals：semantic_approved、raw_line_candidate_approved、contour_raw_closed_approved、ps_selection_fill_authorized、ps_selection_fill_approved；各自保存用户原话或对话定位、日期与实际绑定哈希。未获批准为 pending，不能填伪造时间或 true。
- qa：坐标核验、输入不可变、外沿 Alpha 字节差异、RGB 非零计数、平面判定列表、目视结果与限制。

这些字段用于保存项目上下文。程序实际读取的必填字段见 [授权与导出](instances.md)。试验记录计划、引擎和授权哈希。正式任务另存曲线、审核范围、归属图、清单及对应绑定。

复用情景检查：

1. 用户仅要 S1＋Raw：完成中期包，不进入白化/填充。
2. 用户要求整套但尚无语义审批：先做并交付 S1 审核，不伪造批准。
3. 已有当前对象完整有效授权：核验实际哈希后继续，不重复要授权。
4. 改过 S1：失效旧语义审批和绑定 Raw，不能直接复用后半段。
5. 只缺浅灰线导致漏填：排查诊断阈值与连通域，保持连续线条不变。
6. 超宽图：整幅补白与一次全局校准，不按对象拼接。
7. 要透明黑图：RGB=0；只有另行要彩色抠图时才涉及原图 RGB＋新 Alpha。
8. 要全部单体：按 [单体抠图](instances.md) 保存主体总表、各 ID 的配件锚点和遮挡关系、S1 范围图、归属图、对位记录、阶段二授权及文件哈希。尚无授权时停在语义与编号核对。
9. 曲线任务核对 review.json 的 method 字段为 semantic-contours-v4，小样的 audit.json 不可作为正式验收。
10. 逐件记录 review.json 和独立目视验收单（ID、六项结果、坐标、证据、问题及修订版本）。pending_visual_review 不能当作验收通过。缺失批次报告时目录内产物按未完成处理。
