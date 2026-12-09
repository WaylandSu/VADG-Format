#define VADG_STATIC
#include "../../codec-lib/include/vadg_codec.h"
#include <cstdio>
#include <cstring>
#include <vector>
static std::vector<uint8_t> img(uint32_t w,uint32_t h){
  std::vector<uint8_t> p(size_t(w)*h*4);
  for(uint32_t i=0;i<w*h;++i){p[i*4]=uint8_t(i*7);p[i*4+1]=uint8_t(i*13);p[i*4+2]=uint8_t(i*3);p[i*4+3]=255;}
  return p;
}
int main(){
  auto px=img(64,64);int fails=0;
  // retired scheme ids 0x03, 0x04, 0x06, 0x09 must be rejected
  for(uint8_t sid : {uint8_t(0x03),uint8_t(0x04),uint8_t(0x06),uint8_t(0x09)}){
    VadgEncodeParams p;vadgEncodeParamsInit(&p);
    p.width=64;p.height=64;p.rgba=px.data();p.rgbaSize=px.size();
    p.colorModel=VADG_MODEL_INDEXED;p.colorDepth=8;p.alphaDepth=0;p.colorScheme=sid;
    VadgBuffer o{};VadgStatusInfo s{};
    int rc=encodeVadg(&p,&o,&s);
    std::printf("encode scheme 0x%02X rc=%d (%s)\n",sid,rc,s.message);
    if(rc==VADG_OK){std::printf("  FAIL: retired scheme encodable\n");++fails;}
  }
  // retired algorithm ids in CUSTOM must be rejected
  for(uint8_t aid : {uint8_t(0x02),uint8_t(0x03),uint8_t(0x05),uint8_t(0x06),uint8_t(0x07),uint8_t(0x09)}){
    VadgEncodeParams p;vadgEncodeParamsInit(&p);
    p.width=64;p.height=64;p.rgba=px.data();p.rgbaSize=px.size();
    p.colorModel=VADG_MODEL_DIRECT;p.colorDepth=8;p.alphaDepth=0;p.colorFormat=0;p.alphaFormat=0;p.premultipliedHint=0;
    p.colorScheme=VADG_SCHEME_CUSTOM;p.alphaScheme=0;
    uint8_t par[1]={0};VadgStageConfig st{};st.algorithmId=aid;st.params=par;st.paramsLen=1;
    p.customColorStages=&st;p.customColorStageCount=1;
    VadgBuffer o{};VadgStatusInfo s{};
    int rc=encodeVadg(&p,&o,&s);
    std::printf("CUSTOM alg 0x%02X rc=%d (%s)\n",aid,rc,s.message);
    if(rc==VADG_OK){std::printf("  FAIL: retired algorithm usable\n");++fails;}
  }
  // surviving schemes
  for(uint8_t sid : {uint8_t(0x00),uint8_t(0x08)}){
    VadgEncodeParams p;vadgEncodeParamsInit(&p);
    p.width=64;p.height=64;p.rgba=px.data();p.rgbaSize=px.size();
    p.colorModel=VADG_MODEL_INDEXED;p.colorDepth=8;p.alphaDepth=(sid==0x08)?4:0;
    p.colorFormat=VADG_CF_RGB8;p.alphaFormat=VADG_AF_U8;
    p.colorScheme=sid;p.alphaScheme=(sid==0x08)?sid:0;
    VadgBuffer o{};VadgStatusInfo s{};int rc=encodeVadg(&p,&o,&s);
    std::printf("scheme 0x%02X rc=%d bytes=%zu msg=%s\n",sid,rc,o.size,s.message);
    if(rc!=VADG_OK)++fails;else vadgBufferFree(&o);
  }
  // quantization still works and reports lossy
  {
    VadgEncodeParams p;vadgEncodeParamsInit(&p);
    p.width=64;p.height=64;p.rgba=px.data();p.rgbaSize=px.size();
    p.colorModel=VADG_MODEL_INDEXED;p.colorDepth=16;p.alphaDepth=0;p.colorFormat=VADG_CF_RGB8;p.alphaFormat=VADG_AF_U8;
    p.colorScheme=0x08;p.quantizeColors=32;
    VadgBuffer o{};VadgStatusInfo s{};int rc=encodeVadg(&p,&o,&s);
    VadgImage im{};VadgStatusInfo ds{};int drc=decodeVadg(o.data,o.size,&im,&ds);
    std::printf("quantized S8 rc=%d decode=%d lossy=%d depth=%u msg=%s dmsg=%s\n",rc,drc,im.colorLossy,im.colorDepth,ds.message,im.warnings);
    if(rc!=VADG_OK||drc!=VADG_OK||im.colorLossy==0||im.colorDepth!=5)++fails;
    vadgImageFree(&im);vadgBufferFree(&o);
  }
  std::printf("failures=%d\n",fails);return fails?1:0;
}
