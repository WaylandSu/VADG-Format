// Decisive S3 test: real-world 4-bit INDEXED images produced by dithering,
// plus systematic palette-size sweeps. These are the most plausible niches
// for S3's nibble-level Huffman (each byte = two 4-bit pixel indices).
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#define VADG_STATIC
#include "../../codec-lib/include/vadg_codec.h"
#include <algorithm>
#include <climits>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <random>
#include <string>
#include <vector>
struct Api {
    HMODULE h=nullptr;
    void(*init)(VadgEncodeParams*)=nullptr;
    int(*encode)(const VadgEncodeParams*,VadgBuffer*,VadgStatusInfo*)=nullptr;
    int(*decode)(const uint8_t*,size_t,VadgImage*,VadgStatusInfo*)=nullptr;
    void(*bufFree)(VadgBuffer*)=nullptr; void(*imgFree)(VadgImage*)=nullptr;
    bool load(const char*p){h=LoadLibraryA(p);if(!h)return false;
        init=(decltype(init))GetProcAddress(h,"vadgEncodeParamsInit");
        encode=(decltype(encode))GetProcAddress(h,"encodeVadg");
        decode=(decltype(decode))GetProcAddress(h,"decodeVadg");
        bufFree=(decltype(bufFree))GetProcAddress(h,"vadgBufferFree");
        imgFree=(decltype(imgFree))GetProcAddress(h,"vadgImageFree");
        return init&&encode&&decode&&bufFree&&imgFree;}
    void unload(){if(h)FreeLibrary(h);}
}api;
struct Res{long bytes=-1;bool ok=false;std::string err;};
static Res measure(const std::vector<uint8_t>&px,uint32_t w,uint32_t h,uint8_t cd,int s,int f){
    Res r; VadgEncodeParams p; api.init(&p);
    p.width=w;p.height=h;p.rgba=px.data();p.rgbaSize=px.size();
    p.colorModel=VADG_MODEL_INDEXED;p.colorDepth=cd;p.alphaDepth=0;
    p.colorScheme=(uint8_t)s;p.alphaScheme=0;
    p.colorFormat=VADG_CF_RGB8;p.alphaFormat=VADG_AF_U8;
    p.colorFilter=(uint8_t)f;p.alphaFilter=0;
    VadgBuffer out{};VadgStatusInfo st{};
    if(api.encode(&p,&out,&st)!=VADG_OK){r.err=st.message[0]?st.message:"fail";return r;}
    r.bytes=(long)out.size;
    VadgImage img{};VadgStatusInfo ds{};r.ok=(api.decode(out.data,out.size,&img,&ds)==VADG_OK);api.imgFree(&img);
    api.bufFree(&out);return r;
}
// Floyd-Steinberg dithering of a smooth gradient source into a small palette.
static std::vector<uint8_t> ditherFS(uint32_t w,uint32_t h,int levels,uint32_t seed){
    std::vector<double> buf(size_t(w)*h);
    for(uint32_t y=0;y<h;++y)for(uint32_t x=0;x<w;++x){
        buf[size_t(y)*w+x] = (double(x)/(w-1)*0.6 + double(y)/(h-1)*0.4);
    }
    // add smooth sinusoidal luminance to create banding that dithering breaks up
    for(uint32_t y=0;y<h;++y)for(uint32_t x=0;x<w;++x)
        buf[size_t(y)*w+x]=0.5+0.5*std::sin(double(x)/w*6.28*1.5)*std::cos(double(y)/h*6.28);
    std::vector<uint8_t> px(size_t(w)*h*4);
    for(uint32_t y=0;y<h;++y)for(uint32_t x=0;x<w;++x){
        double old=buf[size_t(y)*w+x];
        int v=(int)std::lround(old*(levels-1)); v=std::max(0,std::min(levels-1,v));
        double err=old-double(v)/(levels-1);
        auto add=[&](int dx,int dy,double e){if(x+dx<w&&y+dy<h)buf[size_t(y+dy)*w+(x+dx)]+=e;};
        add(1,0,err*7.0/16); add(-1,1,err*3.0/16); add(0,1,err*5.0/16); add(1,1,err*1.0/16);
        int g=v*255/(levels-1?levels-1:1);
        uint8_t* p=&px[(size_t(y)*w+x)*4];p[0]=g;p[1]=g;p[2]=g;p[3]=255;
    }
    return px;
}
// Ordered (Bayer 4x4) dithering.
static std::vector<uint8_t> ditherBayer(uint32_t w,uint32_t h,int levels){
    static const int bayer[16]={0,8,2,10,12,4,14,6,3,11,1,9,15,7,13,5};
    std::vector<uint8_t> px(size_t(w)*h*4);
    for(uint32_t y=0;y<h;++y)for(uint32_t x=0;x<w;++x){
        double v=0.5+0.5*std::sin(double(x)/w*6.28*1.5)*std::cos(double(y)/h*6.28);
        double t=(bayer[(y%4)*4+(x%4)]+0.5)/16.0-0.5;
        v=std::max(0.0,std::min(1.0,v+t*(1.0/levels)));
        int q=(int)std::lround(v*(levels-1));
        int g=q*255/(levels-1?levels-1:1);
        uint8_t* p=&px[(size_t(y)*w+x)*4];p[0]=g;p[1]=g;p[2]=g;p[3]=255;
    }
    return px;
}
struct Best{double ratio=1e9;long s3=0;long comp=0;int compSid=0;};
int main(int argc,char**argv){
    if(!api.load(argc>1?argv[1]:"./vadg.dll"))return 1;
    const uint32_t sizes[][2]={{16,16},{32,32},{48,48},{64,64},{96,96},{128,128},{256,256}};
    const int levelsArr[]={2,3,4,5,6,8,12,16};
    const int schemes[]={0,1,3,4,5};
    const int filters[]={0,1,2,3,4};
    int total=0,s3win=0,s3strict=0;
    std::printf("%-8s %-6s %-5s %8s %8s %8s %6s\n","content","size","lvl","S3","bestOther","byScheme","strict");
    for(int d=0;d<2;++d) for(int lvl:levelsArr) for(auto&sz:sizes){
        std::vector<uint8_t> px = d==0 ? ditherFS(sz[0],sz[1],lvl,7) : ditherBayer(sz[0],sz[1],lvl);
        std::vector<std::pair<int,long>> best;
        for(int s:schemes){
            long bmin=LONG_MAX;
            for(int f:filters){Res r=measure(px,sz[0],sz[1],4,s,f);if(r.ok&&r.bytes>=0)bmin=std::min(bmin,(long)r.bytes);}
            if(bmin!=LONG_MAX)best.push_back({s,bmin});
        }
        auto it=std::find_if(best.begin(),best.end(),[](const std::pair<int,long>&p){return p.first==3;});
        if(it==best.end())continue;
        long s3=it->second;long bo=LONG_MAX;int bs=-1;
        for(auto&p:best)if(p.first!=3&&p.second<bo){bo=p.second;bs=p.first;}
        total++;
        bool strict = s3<bo; bool co=s3<=bo; if(co)s3win++; if(strict)s3strict++;
        if(co)std::printf("%-8s %-6s %-5d %8ld %8ld S%-6d %s\n",
            d==0?"FS":"Bayer", (std::to_string(sz[0])+"x"+std::to_string(sz[1])).c_str(),lvl,s3,bo,bs,strict?"YES":"tie");
    }
    std::printf("\n=== DITHER SUMMARY ===\ntotal=%d s3_co_min=%d s3_strict=%d\n",total,s3win,s3strict);
    api.unload();return 0;
}
