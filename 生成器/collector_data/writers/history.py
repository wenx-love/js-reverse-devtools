"""从头重抓会整份替换旧结果：替换前把旧的复制一份。只复制，不移动，也不清理更早的备份。"""
from pathlib import Path
import shutil
import tempfile
import time

from .atomic import OutputConflict, file_stamp, when_released


HISTORY_NAME = '历史结果'


def keep_previous(primary, exports=()):
    """把主结果和派生文件复制到同目录的 历史结果/<主结果的保存时间>/，返回那个目录；没有主结果返回 None。
    主结果复制不成就抛 OSError；派生文件能从主结果重建，复制不了的跳过。"""
    primary = Path(primary)
    stamp = file_stamp(primary)
    if stamp is None:
        return None
    root = primary.parent / HISTORY_NAME
    root.mkdir(exist_ok=True)
    draft = Path(tempfile.mkdtemp(dir=root, prefix='.'))
    try:
        shutil.copy2(primary, draft / primary.name)
        if file_stamp(primary) != stamp:
            raise OutputConflict('备份期间主结果已变化')
        for path in map(Path, exports):
            try:
                if file_stamp(path) is not None:
                    shutil.copy2(path, draft / path.name)
            except OSError:
                (draft / path.name).unlink(missing_ok=True)
        name = time.strftime('%Y%m%d-%H%M%S', time.localtime(stamp[3] / 1e9))
        folder, number = root / name, 1
        while folder.exists():
            number += 1
            folder = root / f'{name}-{number}'
    except BaseException:
        shutil.rmtree(draft, ignore_errors=True)
        raise
    try:
        when_released(lambda: draft.rename(folder))
    except OSError:   # 改不了名，内容也已经复制完整，就留着临时的名字
        return draft
    return folder
