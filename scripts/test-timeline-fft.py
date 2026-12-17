"""Run after npm run demo:fft. Requires Python Playwright and Chromium."""
import argparse
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1] / "artifacts" / "timeline-fft"


def exercise(page):
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.add_init_script("""
        window.addEventListener('message', event => {
          if (event.data?.command !== 'fftUpdate' || !event.data.frame) return;
          if (window.interruptFft) event.stopImmediatePropagation();
          else window.lastFftFrame = event.data;
        });
    """)
    page.goto((ROOT / "index.html").as_uri())
    page.wait_for_load_state("networkidle")
    page.set_default_timeout(5000)

    def choose(name):
        page.get_by_role("listitem", name=name).click(button="right")
        page.get_by_role("menuitem").click()
        page.mouse.move(5, 5)

    time = page.locator("canvas").first
    original = time.bounding_box()
    choose("signal_mix")
    peaks = page.locator('[aria-label="峰值中心频率"]')
    expect(peaks).to_contain_text("#3 300 Hz")
    assert peaks.locator("span").all_text_contents() == ["#1 50 Hz", "#2 120 Hz", "#3 300 Hz"]
    assert len(page.workers) == 1
    frequency = page.locator('canvas[aria-label="单边幅度谱"]')
    assert abs(time.bounding_box()["width"] * 2 - original["width"]) < 1
    assert time.bounding_box()["height"] == frequency.bounding_box()["height"]
    assert time.bounding_box()["y"] == frequency.bounding_box()["y"]
    # Hide the time trace before comparing the two grid backgrounds.
    visible = page.get_by_role("listitem", name="signal_mix").get_by_role("checkbox")
    visible.uncheck()
    page.wait_for_timeout(100)
    compare_grid = """() => {
      const [a,b] = [...document.querySelectorAll('canvas')].map(c => c.getContext('2d'));
      const h = a.canvas.height - 36;
      for (let i=1; i<15; i++) {
        const y = Math.floor(8 + h * i / 30);
        const sample = ctx => ctx.getImageData(401,y,1,1).data;
        if (String(sample(a)) !== String(sample(b))) return false;
      }
      return true;
    }"""
    for theme, bg in [("vscode-light", "#ffffff"), ("vscode-high-contrast", "#000000"),
                      ("vscode-dark", "#1e1e1e")]:
        page.evaluate("""([theme,bg]) => {
          document.body.className = theme;
          document.body.style.setProperty('--vscode-editor-background',bg);
        }""", [theme, bg])
        page.wait_for_timeout(150)
        assert page.evaluate(compare_grid), "Grid colors or divisions differ in " + theme
    visible.check()
    page.wait_for_timeout(150)
    page.screenshot(path=ROOT / "preview.png")
    count = page.get_by_label("峰值数量")
    count.select_option("2")
    expect(peaks.locator("span")).to_have_count(2)
    count.select_option("5")
    expect(peaks.locator("span")).to_have_count(3)
    labels = page.get_by_label("标注峰值频率")
    labels.uncheck()
    expect(peaks).to_have_count(0)
    expect(frequency).to_be_visible()
    labels.check()
    expect(peaks).to_contain_text("300 Hz")

    follow = page.get_by_label("追踪", exact=True)
    follow.uncheck()
    frozen = page.get_by_text("已冻结", exact=False)
    expect(frozen).to_be_visible()
    interval = frozen.inner_text()
    page.wait_for_timeout(350)
    assert frozen.inner_text() == interval
    frozen_image = frequency.evaluate("canvas => canvas.toDataURL()")
    # Simulate the host invalidating the sampling window while the display is frozen.
    page.evaluate("""() => {
      window.interruptFft = true;
      window.postMessage({ ...window.lastFftFrame, frame: undefined, count: 0, reason: '调试会话已结束' }, '*');
    }""")
    page.wait_for_timeout(250)
    expect(frozen).to_have_text(interval, timeout=1000)
    expect(peaks).to_contain_text("300 Hz")
    assert frequency.evaluate("canvas => canvas.toDataURL()") == frozen_image
    time.click(button="right", position={"x": 50, "y": 60})
    expect(follow).to_be_checked()
    expect(frozen).not_to_be_visible()
    expect(page.get_by_role("status")).to_have_text("调试会话已结束")
    page.evaluate("window.interruptFft = false")
    page.get_by_label("FFT 点数").select_option("512")
    expect(page.get_by_text("Δf 4 Hz", exact=False)).to_be_visible()

    follow.uncheck()
    time.click(position={"x": 110, "y": 120})
    time.click(position={"x": 465, "y": 120})
    selection = page.get_by_text("A/B ·", exact=False)
    expect(selection).to_be_visible()
    previous = selection.inner_text()
    count = int(previous.split(" · ")[-1].split()[0])
    assert 8 <= count < 512
    expect(page.get_by_text("分辨率 ≈", exact=False)).to_be_visible()
    expect(page.get_by_label("最短 A/B 间隔（ms）")).to_have_count(0)
    page.mouse.move(5, 5)
    page.screenshot(path=ROOT / "preview-ab.png")
    box = time.bounding_box()
    page.mouse.move(box["x"] + 465, box["y"] + 120)
    page.mouse.down()
    page.mouse.move(box["x"] + 65, box["y"] + 120, steps=10)
    page.mouse.up()
    expect(selection).not_to_have_text(previous)
    expect(selection).to_be_visible()
    shorter_count = int(selection.inner_text().split(" · ")[-1].split()[0])
    assert 8 <= shorter_count < count
    time.click(button="middle", position={"x": 110, "y": 120})
    expect(selection).to_have_count(0)
    expect(frozen).to_contain_text(" s")
    follow.check()
    expect(frozen).to_have_count(0)

    choose("signal_noise")
    expect(peaks).to_contain_text("123.")
    expect(peaks.locator("span")).to_have_count(1)
    follow.uncheck()
    choose("signal_dc")
    expect(peaks).to_contain_text("未检测到明显峰值")
    expect(frozen).to_contain_text(" s")
    follow.check()
    choose("signal_mix")
    expect(peaks).to_contain_text("300 Hz")
    page.set_viewport_size({"width": 815, "height": 365})
    expect(peaks).to_contain_text("300 Hz")
    expect(page.get_by_role("button", name="关闭 FFT")).to_be_visible()
    page.set_viewport_size({"width": 1260, "height": 470})
    choose("signal_mix")
    expect(frequency).to_have_count(0)
    assert time.bounding_box() == original
    choose("signal_mix")
    expect(peaks).to_contain_text("300 Hz")
    page.get_by_role("button", name="关闭 FFT").click()
    expect(frequency).to_have_count(0)
    choose("signal_step")
    expect(peaks.locator("span").first).to_have_text("#1 50 Hz", timeout=5500)
    expect(peaks.locator("span").first).to_have_text("#1 150 Hz", timeout=5500)
    page.get_by_role("listitem", name="signal_step").get_by_role("button", name="×").click()
    expect(frequency).to_have_count(0)
    page.wait_for_timeout(150)
    assert not page.workers
    assert not errors, errors
    print("PASS: grid, FFT, peaks, tracking, A/B analysis, resize and worker disposal")


if __name__ == "__main__":
    argparse.ArgumentParser(description=__doc__).parse_args()
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        try:
            exercise(browser.new_page(viewport={"width": 1260, "height": 470}))
        finally:
            browser.close()
