"""采集运行代码：过挑战、签名、翻页、解析、写结果。

生成项目时，这个目录连同 settings、export_analysis、html_engine、writers 原样复制成 运行代码/collector_lib/，
所以这几处只能用相对导入，也只能依赖标准库、requests 和（用到时才导入的）iv8、识别验证码的库。
"""
VERSION = "3"   # 运行代码大改时加一；每次生成还会带上内容摘要，区分同一版里的小改动
