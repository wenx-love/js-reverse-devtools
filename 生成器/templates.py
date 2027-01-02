# -*- coding: utf-8 -*-
"""生成项目里几个很短的文件：入口脚本和双击运行的批处理。运行代码是整包复制的，见 collector_data/components.py。"""
import string

from collector_data.components import LIBRARY

COLLECT_SCRIPT = f'''# -*- coding: utf-8 -*-
"""翻页获取接口数据，由「生成采集器」生成。

结果在 ../响应数据/：result.json 每抓到一页就更新一次，中途停止也保留已完成的页，再运行会接着抓；
按设置另存 result.jsonl / result.csv / result.db。返回的是网页时同时保存 page-N.html。

站点信息在同目录的 site.json（重新生成会覆盖），你的设置写 config.json（同名项以它为准）。
运行代码在 {LIBRARY}/，每个项目都一样，不用改。
"""
from pathlib import Path

from {LIBRARY}.runtime.collect import main

if __name__ == "__main__":
    raise SystemExit(main(Path(__file__).resolve().parent))
'''

RUN_CMD_T = string.Template(r'''@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "PY=$PYTHON"
set "PYARG="
if not exist "%PY%" set "PY=py" & set "PYARG=-3.13"
"%PY%" %PYARG% -c "import iv8, requests" >nul 2>nul
if errorlevel 1 set "PY=python" & set "PYARG="
"%PY%" %PYARG% -c "import iv8, requests" >nul 2>nul
if errorlevel 1 echo 没找到装了 iv8 和 requests 的 64 位 Python 3.13。先执行 pip install iv8==0.1.4 requests，或改本文件第 4 行的解释器路径。& pause & exit /b 1
"%PY%" %PYARG% -X utf8 翻页获取数据.py
echo.
pause
''')

# 打包版没有单独的 Python：让生成器 exe 自己跑项目（--run）。
RUN_CMD_EXE_T = string.Template(r'''@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "APP=$APP"
if not exist "%APP%" echo 找不到生成器程序。挪过位置的话，重新生成项目，或改本文件第 4 行的路径。& pause & exit /b 1
"%APP%" --run "%~dp0.."
echo.
pause
''')
