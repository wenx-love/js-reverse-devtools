# -*- coding: utf-8 -*-
"""测试里跑界面的事件循环，和真窗口一样走 mainloop。

不用 root.update() 循环：机器忙、重画慢的时候总有新事件要处理，它会迟迟不返回，
量出来像界面卡了几秒，其实日志和按钮一直在更新。"""
import time


class Loop:
    def __init__(self, root):
        self.root = root
        self.ticks = 0          # 界面线程响应过几次定时器；后台的替身可以据此判断界面还活着

    def until(self, done, timeout=60.0):
        """跑到 done() 成立或超时，返回界面相邻两次响应的最长间隔（秒）。"""
        started = last = time.monotonic()
        longest = 0.0

        def tick():
            nonlocal last, longest
            now = time.monotonic()
            longest, last = max(longest, now - last), now
            self.ticks += 1
            if done() or now - started > timeout:
                self.root.quit()
            else:
                self.root.after(10, tick)

        self.root.after(10, tick)
        self.root.mainloop()
        return longest

    def wait_ticks(self, count, timeout=30.0):
        """给后台线程用：等界面再响应 count 次；界面一直没动静返回 False。"""
        target, end = self.ticks + count, time.monotonic() + timeout
        while self.ticks < target:
            if time.monotonic() > end:
                return False
            time.sleep(0.01)
        return True
