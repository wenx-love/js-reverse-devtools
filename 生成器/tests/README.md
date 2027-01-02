# 生成采集器回归测试

## 运行

```powershell
# 改完代码跑这个：离线全部，几个脚本同时跑，约一分钟
python tests\run_all.py --skip-live

# 只跑 test_local*.py，在一个进程里跑完
python tests\run_all.py --local-only

# 连同要联网的两项（test_item23.py、test_gs_html.py --selftest），要有这两个站的真实导出件
python tests\run_all.py
```

依赖和生成器一样（见仓库 README 的「源码运行」），不需要浏览器，离线部分不访问网络。每个脚本单独一个进程，超过 240 秒算超时；passed / failed / timed_out / skipped 分别汇总，失败的会打印最后一段输出。默认同时跑 CPU 核数的一半、最多 4 个，用 `--jobs N` 改。三个量界面响应的测试放在最后单独跑，免得和别的抢 CPU。

单独跑一个：`python -X utf8 tests\test_local_runtime.py`。

## 固定样本

`fixtures/rounds/<名字>/` 是 28 份导出件，跟着仓库走，不随本机的导出件变化：

- 25 份由 `freeze_sample.py` 从真实导出件做成：脚本只留影响分析的片段；正文、请求参数、返回内容、Cookie、请求头全部换成同形状的假值；响应头只留状态行、Content-Type、Cookie 和加速乐标记。做完会核对分析结果和原件一致，不一致就报错不写。
- `www.acftu.org`、`www.lanzhou.gov.cn`、`wwj.gansu.gov.cn` 三份没有原件了，照页面结构手写。

测试里用 `samples.sample("域名")` 取一份，`samples.all_samples()` 取全部。

加一份新样本：

```powershell
python tests\freeze_sample.py <真实导出目录> <名字>   # 最后会列出仍和原件相同的长字符串，放进仓库前人工看一遍
python tests\make_samples_snapshot.py                 # 更新 samples_expected.json，核对差异
```

`samples_expected.json` 是全部固定样本的分析结果和预判文字。有意改了识别规则时重新生成，并逐条看差异。

真实导出件含登录凭据，不进仓库。只有联网测试和下面的对比用它，默认在仓库旁边的 `瑞数测试/`，用环境变量 `RUISHU_SAMPLES` 改位置：

```powershell
python tests\compare_samples.py <改前的仓库副本>      # 同一批真实导出件，改前改后的分析结果差在哪
```

## 写测试用得上的

| 文件 | 用途 |
|---|---|
| `load_project.py` | `load_collector(项目目录, 设置=值)` 按项目实际的设置建采集器；`run(采集器, 取页函数)` 跑一次采集、返回退出码和日志；`saved()` 读结果；`Reply` 假响应；`generate_small_project()` 现场生成一个小项目 |
| `fake_site.py` | 假服务器 `FakeSite` 和五种翻页方式（页码在请求体、地址路径、XML 记录区间、页面链接、页面表单）；`firewall_page()` 是创宇盾的拦截页 |
| `protected_site.py` | 离线的假瑞数站 `ProtectedSite`：挑战、改写请求、加密信封、会话过期都有，脚本由真的 iv8 执行 |
| `ui_loop.py` | `Loop(root).until(条件)` 跑界面的事件循环，返回界面最长停了多久；后台替身用 `wait_ticks()` 确认界面还在响应 |

替换函数时，入口脚本 `生成采集器.py` 只是把各包里的名字取进来，改 `g.某某` 不影响实际调用，要改用到它的那个模块，例如自检的 `collector_project.selftest.selftest`、窗口的 `collector_ui.app.ScriptTask`。界面的两个子进程入口是窗口实例上的 `app.run_prepare` / `app.run_selftest`，替身要能接收多余的关键字参数（`**_`）。没换上的自检替身会让真正的自检去连站点。

## 脚本说明

### 运行库和生成的项目

| 脚本 | 内容 |
|---|---|
| `test_local_runtime.py` | 运行库整包复制、静态检查（用到的设置名都存在、模块没漏列、只引用允许的包）、失败状态怎么传到自检 |
| `test_local_protected_site.py` | 端到端：生成的项目用自己带的运行库在假瑞数站上跑完。JSON / 表单 / multipart / GET、加密信封、页面签名、会话过期、表单翻页、加速乐、接口在别的子域时的请求头、脚本出错时的说明 |
| `test_local_run_safety.py` | 旧结果先备份；自动模式抓到网站当时的最后一页，结束页设小了说明哪几页没抓；导出文件被占用时只补写不重新抓；记录列表认定后不换、会话失效重新过挑战、5xx 等一等再要、自检遇到 403/429 不整轮重跑 |
| `test_local_upgrade.py` | `--upgrade` 只换运行代码；写入失败整体还原；早先格式的项目拒绝并说明 |
| `test_local_generate.py` | 签名头怎么处理、登录凭据只进 `登录凭据.json`、旧配置的值迁移、一键运行脚本里的解释器路径 |
| `test_local_site_config.py` | `site.json` / `config.json` 的分工，重新生成时各项怎么保留，界面同步页码只写 `config.json` |
| `test_local_contract5.py`、`test_local_export_analysis.py` | 导出格式版本 5：两条样例确认页码字段；导出件带的签名、解密函数核对和现算 |
| `test_local_captcha_retry.py` | 五种翻页方式下，验证码通过后重新请求被拦下的那一页，不丢页、不重复；接口用 HTTP 500 要验证码时马上去过，服务器忙的时候不误认；验证码中途过期再过一次 |
| `test_local_firewall.py` | 被网站防火墙拦下时写出原因、该等的等、一开始就被拒的不反复撞、抓到一半被拒的等一等；提示不错怪验证码；补的统计 Cookie 和页面写的一样 |
| `test_local_static_head.py` | 静态列表从中间页导出时先回到第 1 页 |
| `test_local_search_paging_links.py` | 搜索词字段、页码起点、详情链接、SQLite 各列 |
| `test_local_url_concat.py` | 查询串整个被加密时，从页面脚本拼地址的写法还原参数 |
| `test_local_record_fields.py` | 子元素没有 class 的列表：摘要、来源、日期各归各位 |

### 数据核对、写盘和项目保护

| 脚本 | 内容 |
|---|---|
| `test_local_data.py` | 空列表、重复记录、页数矛盾、导出内容和排序差异 |
| `test_local_writers.py` | 单格式重建、部分失败、主文件变动、CSV 新增列、追加失败回滚、文件被占用 |
| `test_local_integrity.py` | 部分重叠、整页重复、断点恢复和备份、四种结果文件互相核对 |
| `test_local_components.py` | 新旧配置读取、只读检查和脱敏、切换结果目录时的状态重置 |
| `test_local_project.py` | 旧配置升级、写入失败回滚、保留其他窗口的修改 |
| `test_incremental_save.py` | 每页原子更新 `result.json`，中途停止或出错都保留已完成页 |
| `test_review_fixes.py` | 独立审查发现的问题：自检隔离、指纹和游标续采、非法范围、SQLite 替换和文件锁、协议错误、二进制响应 |
| `test_round2_features.py` | 子进程分析、缓存、HTML 引擎、GraphQL / JSON-RPC、签名模板、CSV / SQLite、去重、指纹、界面日志限行 |

### 分析导出件

| 脚本 | 内容 |
|---|---|
| `test_samples_regression.py` | 全部固定样本的分析结果和预判文字与快照一致；自检失败提示的分类 |
| `test_fuzzy_page.py`、`test_total_fuzzy.py` | 分页字段和总条数怎么认；各站点样本的页码字段 |
| `test_preflight.py` | 预判文字和界面流程 |
| `test_js_tpl_extract.py`、`test_nested_paging_xhr_json.py` | 从页面脚本和响应里还原请求模板、分页 |
| `test_extra_headers.py`、`test_body_sign.py`、`test_form_cipher.py` | 登录请求头、请求体签名、加密表单 |
| `test_ecp_maxpages.py`、`test_eps_gen.py`、`test_gs_html.py`、`test_chsi_image_params.py`、`test_url_path_paging.py`、`test_trs_jpage.py`、`test_stage2_referer.py`、`test_ruishu_dynamic_url.py`、`test_pnum_marker_warn.py`、`test_static_html_links.py`、`test_static_html_resume.py` | 在具体站点上遇到过的问题，各用那个站的样本，说明写在脚本开头 |
| `test_item23_runtime.py`、`test_adaptive_delay.py` | 停止依据和续采；被限流时逐级放慢 |

### 界面和自检

| 脚本 | 内容 |
|---|---|
| `test_no_popup_run_gate.py` | 不弹窗，自检通过才能点「运行采集」 |
| `test_generate_responsive.py` | 生成和自检时界面不卡；取消、超时 |
| `test_selftest_stream_skip_cancel.py`、`test_selftest_cleanup.py` | 自检日志实时显示、确定性失败不重试；取消、超时、崩溃后的清理 |
| `test_page_range.py` | 界面上填的页码就是实际用的（重新生成、运行前、命令行）；程序填的最大页数不写死；安全上限放宽但不盖掉手改的 |
| `test_ui_review_fixes.py` | 页码同步、结束页写失败、生成中换目录、关窗终止子进程、有文件没写成时的说法 |
| `collector_stop_ui_check.py` | 停止、重跑和清理；不在 `run_all.py` 里，单独运行 |
| `test_item23.py` | 联网：欧冶的真实导出件在子进程里自检 |
