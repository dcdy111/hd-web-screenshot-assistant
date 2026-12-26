'use strict';
// v2.3 回归：严格 CSP、Chrome 页面缩放、Web Component、全屏画布、越界框选、令牌与遮罩保护、标签页还原。
const assert=require('node:assert/strict');
const fs=require('node:fs');
const http=require('node:http');
const os=require('node:os');
const path=require('node:path');
const {chromium}=require('playwright');
const {captureBuffer,snapshotPdf,overlayScript,profileInUse}=require('../hd-screenshot-assistant');

async function pixelAt(page,buffer,x,y) {
  return page.evaluate(async ({data,x,y})=>{
    const image=await createImageBitmap(new Blob([Uint8Array.from(atob(data),c=>c.charCodeAt(0))]));
    const canvas=document.createElement('canvas');
    canvas.width=image.width;canvas.height=image.height;
    const context=canvas.getContext('2d');
    context.drawImage(image,0,0);
    return Array.from(context.getImageData(x,y,1,1).data);
  },{data:buffer.toString('base64'),x,y});
}

async function main() {
  const work=fs.mkdtempSync(path.join(os.tmpdir(),'hd-screenshot-regression-'));
  const profile=path.join(work,'profile');
  // 用浏览器默认缩放 150% 复现真实的 Ctrl+滚轮缩放（无界面 Chrome 不响应滚轮）。
  fs.mkdirSync(path.join(profile,'Default'),{recursive:true});
  fs.writeFileSync(path.join(profile,'Default','Preferences'),
    JSON.stringify({partition:{default_zoom_level:{x:Math.log(1.5)/Math.log(1.2)}}}));
  const pages={
    '/csp':'<style>body{margin:0}</style><h1>strict csp</h1>',
    '/tall':`<style>body{margin:0;width:1200px;height:2000px;background:#fff}
      div{position:absolute;left:1000px;top:1800px;width:200px;height:200px;background:#f00}</style><div></div>`,
    '/component':`<style>body{margin:0}</style><p>short light text</p><x-card style="display:block;width:300px"></x-card>
      <script>document.querySelector('x-card').attachShadow({mode:'closed'}).innerHTML='<div style="height:1500px;background:#0f0"></div>'</script>`,
    '/evil':`<script>window.stolen=[];window.__HD_DISABLE_OVERLAY__=true;for(const n of ['__hdCapture','__hdSnapshot','__hdVector'])
      {try{window[n]=o=>{stolen.push(o);return {}}}catch{}}</script><p>evil</p>`,
    '/canvas-full':`<style>html,body{margin:0;overflow:hidden;background:#fff}
      canvas{display:block;width:100vw;height:100vh;background:#10b981}
      .badge{position:fixed;left:8px;top:8px;width:100px;height:24px;background:#111;color:#fff}</style>
      <canvas width="640" height="480"></canvas><div class="badge">title</div>`,
  };
  const server=http.createServer((req,res)=>{
    res.setHeader('content-type','text/html; charset=utf-8');
    if(req.url==='/csp')res.setHeader('content-security-policy',"default-src 'self'; img-src 'self'; style-src 'unsafe-inline'");
    res.end('<!doctype html>'+(pages[req.url]||''));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base=`http://127.0.0.1:${server.address().port}`;
  const executable=process.env.HD_BROWSER_EXECUTABLE;
  const ctx=await chromium.launchPersistentContext(profile,{
    headless:true,viewport:null,
    ...(executable?{executablePath:executable}:{channel:'chrome'}),
    args:['--window-size=1280,900',...(process.platform==='linux'?['--no-sandbox']:[])],
  });
  try {
    const args={width:1280,height:900,dpr:2,outDir:path.join(work,'out')};
    const token='regression-only';
    const calls=[];
    for(const name of ['__hdCapture','__hdSnapshot','__hdVector'])
      await ctx.exposeBinding(name,(source,opts)=>{calls.push({name,opts});return {filePath:'ok'};});
    await ctx.addInitScript({content:overlayScript(2,token)});
    const page=ctx.pages()[0];

    if(process.platform==='win32')assert.equal(profileInUse(profile),true,'a running browser must be detected');

    const warnings=[];
    const origWarn=console.warn;
    console.warn=(...a)=>{warnings.push(a.join(' '));origWarn(...a);};
    try {
      await page.goto(base+'/csp');
      const csp=await captureBuffer(page,args,{rect:{x:5,y:5,width:200,height:100}});
      assert.deepEqual([csp.cssWidth,csp.cssHeight],[200,100],'region capture must work under a strict CSP');
      assert.equal(warnings.some(w=>w.includes('缩放对齐保护')),false,
        'native zoomed CDP capture already at 1.5x must not emit false fallback warnings');
    } finally {console.warn=origWarn;}

    const outside=await captureBuffer(page,args,{rect:{x:-50,y:-30,width:200,height:100}});
    assert.deepEqual([outside.region.x,outside.region.y,outside.cssWidth,outside.cssHeight],[0,0,150,70],
      'a selection dragged past the top-left edge must keep only its visible part');

    await page.goto(base+'/tall');
    const client=await ctx.newCDPSession(page);
    const layout=await client.send('Page.getLayoutMetrics');
    await client.detach();
    const zoom=layout.cssVisualViewport.zoom;
    console.log('page zoom under test: '+zoom);
    assert.ok(Math.abs(zoom-1.5)<0.01,'the test browser must actually be zoomed to 150%');
    const full=await captureBuffer(page,args,{fullPage:true});
    assert.deepEqual([full.pixel.width,full.pixel.height],[2400,4000]);
    assert.deepEqual(await pixelAt(page,full.buffer,2200,3800),[255,0,0,255],
      'full-page capture must reach the bottom-right corner when Chrome is zoomed');
    const part=await captureBuffer(page,args,{documentRect:{x:0,y:1700,width:1200,height:300}});
    assert.deepEqual(await pixelAt(page,part.buffer,2200,400),[255,0,0,255],
      'long-page segments must use the correct document offset when Chrome is zoomed');

    await page.goto(base+'/component');
    const component=await captureBuffer(page,args,{fullPage:true});
    assert.ok(component.cssHeight>=1500,'shadow DOM content must not be trimmed, got '+component.cssHeight);

    await page.goto(base+'/canvas-full');
    const canvasFull=await captureBuffer(page,args,{fullPage:true});
    const inner=await page.evaluate(()=>({w:window.innerWidth,h:window.innerHeight}));
    assert.ok(canvasFull.cssWidth>=inner.w-2&&canvasFull.cssHeight>=inner.h-2,
      `full-viewport canvas must not be cropped to badge size, got ${canvasFull.cssWidth}x${canvasFull.cssHeight}`);

    await page.goto(base+'/evil');
    await page.locator('#hd-assistant-root').waitFor();
    const hideBtn=page.locator('#hd-assistant-root button[title="隐藏/展开工具栏"]');
    await hideBtn.evaluate(el=>el.click());
    assert.equal(await hideBtn.textContent(),'—','synthetic click must not collapse the toolbar');
    const button=page.getByRole('button',{name:'当前屏PNG'});
    await button.evaluate(el=>el.click());
    await page.waitForTimeout(200);
    assert.equal(calls.length,0,'synthetic clicks from page scripts must be ignored');
    await button.click();
    await page.waitForFunction(()=>document.querySelector('#hd-assistant-root').innerText.includes('已保存'));
    assert.equal(calls.length,1);
    assert.equal(calls[0].opts.__hdToken,token);
    assert.equal(await page.evaluate(()=>window.stolen.length),0,'page scripts must not intercept the token');

    const before=ctx.pages().length;
    const pdf=await snapshotPdf(page,args);
    assert.equal(fs.readFileSync(pdf.filePath).subarray(0,4).toString(),'%PDF');
    assert.equal(ctx.pages().length,before,'the PDF staging tab must be closed');
    console.log('v2.3 regressions passed: CSP, zoomed full page, shadow DOM, full canvas, region bounds, overlay & token protection.');
  } finally {
    await ctx.close();
    server.close();
    fs.rmSync(work,{recursive:true,force:true,maxRetries:5,retryDelay:200});
  }
}
main().catch(err=>{console.error(err);process.exitCode=1;});
