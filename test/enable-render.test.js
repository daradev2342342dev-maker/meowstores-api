import test from "node:test"
import assert from "node:assert/strict"
import { activate } from "../enable-render.mjs"
import {createHmac} from "node:crypto"

// Exercise setup decisions only. No order, provider payment, or remote configuration is touched.
function harness({event=true, extra=false, wrongRepo=false, badSignature=false}={}) {
  const changes=[], modes=[]
  const service={id:"srv-store",ownerId:"owner",branch:"main",
    repo:wrongRepo?"other":"https://github.com/daradev2342342dev-maker/meowstores-api",
    serviceDetails:{url:"https://meowstores-api.onrender.com"}}
  let enabled=false, secret, deployed=false
  async function request(url,options) {
    const {hostname,pathname}=new URL(url)
    assert.equal(options.redirect,"error")
    if(hostname==="api.render.com"){
      assert.equal(options.headers.Authorization,"Bearer management")
      if(pathname==="/v1/services"){
        assert.equal(new URL(url).searchParams.get("name"),"meowstores-api")
        return Response.json([{service}])
      }
      if(pathname==="/v1/logs")return Response.json({logs:event?[{timestamp:new Date().toISOString(),message:"CutLuy event signature verified payment.scanned"}]:[]})
      if(options.method==="PUT"){
        const name=pathname.split("/").pop(),{value}=JSON.parse(options.body)
        changes.push([name,value])
        if(name==="AUTHORIZED_SALES")enabled=value==="true"
        if(name==="CUTLUY_WEBHOOK_SECRET")secret=value
        return new Response(null,{status:204})
      }
      if(pathname.endsWith("/deploys")){
        modes.push(JSON.parse(options.body).deployMode)
        return Response.json({id:"dep-one"})
      }
      if(pathname.endsWith("/deploys/dep-one")){deployed=true;return Response.json({status:"live"})}
    }
    assert.equal(hostname,"meowstores-api.onrender.com")
    assert.equal(options.headers?.Authorization,undefined)
    if(pathname==="/api/payment")return Response.json({paymentProvider:"CUTLUY",checkout:enabled,checkoutState:enabled?"READY":deployed&&!extra?"SALES_PAUSED":"SETUP_REQUIRED"})
    if(pathname==="/api/payments/availability") {
      assert.equal(modes[0],"build_and_deploy")
      return Response.json({provider:"cutluy",available:false,code:extra?"WEBHOOK_REQUIRED":"SALES_PAUSED"})
    }
    if(pathname==="/api/supabase")return Response.json({connected:true})
    if(pathname==="/api/webhooks/cutluy"){
      if(!secret||badSignature)return new Response(null,{status:401})
      const header=options.headers["X-CutLuy-Signature"]
      const t=header.split(",")[0].slice(2)
      assert.equal(header,"t="+t+",v1="+createHmac("sha256",secret).update(t+"."+options.body).digest("hex"))
      const data=JSON.parse(options.body)
      assert.equal(data.type,"store.connection_check")
      return Response.json({nonce:data.nonce})
    }
    throw Error("Unexpected request")
  }
  return {changes,modes,run:()=>activate("management","signing",request,async()=>{},()=>{})}
}
test("setup requires independent signed event and full readiness",async()=>{
  for(const condition of [{event:false},{extra:true},{wrongRepo:true},{badSignature:true}]){
    const {changes,run}=harness(condition)
    await assert.rejects(run)
    assert.ok(!changes.some(([key,value])=>key==="AUTHORIZED_SALES"&&value==="true"))
    if(condition.wrongRepo)assert.equal(changes.length,0)
  }
})
test("setup only writes designated checkout fields to the matched service",async()=>{
  const {changes,modes,run}=harness()
  await run()
  assert.deepEqual(modes,["build_and_deploy","deploy_only"])
  assert.deepEqual(changes,[
    ["AUTHORIZED_SALES","false"],["PUBLIC_API_URL","https://meowstores-api.onrender.com"],
    ["CUTLUY_WEBHOOK_MODE","express"],["CUTLUY_WEBHOOK_SECRET","signing"],["AUTHORIZED_SALES","true"],
  ])
})
