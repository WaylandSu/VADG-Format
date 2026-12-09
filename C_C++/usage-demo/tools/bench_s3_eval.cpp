// S3 (4-bit nibble ANS/Huffman) targeted evaluation.
// Goal: find ANY scenario where S3 is strictly smaller than EVERY other
// retained scheme, giving it a genuine irreplaceable niche. We deliberately
// construct S3-friendly inputs: tiny files (S3 header ~40B vs S1's 256B),
// low INDEXED bit depths, skewed 4-bit symbol distributions, all filters.
//
// Usage: bench_s3_eval.exe [path\to\vadg.dll] [output.csv]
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

static long LongMax(){ return LONG_MAX; }

struct Api {
    HMODULE h = nullptr;
    void (*init)(VadgEncodeParams*) = nullptr;
    int (*encode)(const VadgEncodeParams*, VadgBuffer*, VadgStatusInfo*) = nullptr;
    int (*decode)(const uint8_t*, size_t, VadgImage*, VadgStatusInfo*) = nullptr;
    void (*bufFree)(VadgBuffer*) = nullptr;
    void (*imgFree)(VadgImage*) = nullptr;
    const char* (*schemeName)(uint8_t) = nullptr;
    bool load(const char* path) {
        h = LoadLibraryA(path);
        if (!h) { std::printf("LoadLibrary failed: %s\n", path); return false; }
        init=(decltype(init))GetProcAddress(h,"vadgEncodeParamsInit");
        encode=(decltype(encode))GetProcAddress(h,"encodeVadg");
        decode=(decltype(decode))GetProcAddress(h,"decodeVadg");
        bufFree=(decltype(bufFree))GetProcAddress(h,"vadgBufferFree");
        imgFree=(decltype(imgFree))GetProcAddress(h,"vadgImageFree");
        schemeName=(decltype(schemeName))GetProcAddress(h,"vadgSchemeName");
        return init&&encode&&decode&&bufFree&&imgFree;
    }
    void unload(){ if(h) FreeLibrary(h); h=nullptr; }
} api;

enum { M_TWOCOL=0, M_FOURCOL=1, M_SIXTEENCOL=2, M_SKEW=3, M_GRADIENT=4,
       M_NIBBLEBITS=5, M_RANDOMFEW=6, M_RUNS=7 };
static const char* kModeName[] = {"twocol","fourcol","16col","skew90","gradient",
                                  "nibblebits","randomfew","runs"};

static int pickIdx(int mode,uint32_t x,uint32_t y,uint32_t w,std::mt19937& rng,int N){
    switch(mode){
    case M_TWOCOL: return ((x+y)&1)?(N>1?1:0):0;
    case M_FOURCOL: return (x+y)%(N>4?4:(N>1?N:1));
    case M_SIXTEENCOL: return (x+y*3)%N;
    case M_SKEW: return (rng()%100<90)?0:(N>1?(rng()%(N-1))+1:0);
    case M_GRADIENT: return int((uint64_t)x*(N-1)/(w-1?w-1:1));
    case M_NIBBLEBITS: return (x^y)&(N-1);
    case M_RANDOMFEW: return rng()%(N>3?4:N);
    case M_RUNS: return (x/4+y)%(N>2?2:N);
    }
    return 0;
}

struct Res { long bytes=-1; bool ok=false; std::string err; };
static Res measure(const std::vector<uint8_t>& px,uint32_t w,uint32_t h,
                   uint8_t model,uint8_t cd,uint8_t ad,uint8_t cs,uint8_t as,
                   uint8_t cf,uint8_t af){
    Res r;
    VadgEncodeParams p; api.init(&p);
    p.width=w; p.height=h; p.rgba=px.data(); p.rgbaSize=px.size();
    p.colorModel=model; p.colorDepth=cd; p.alphaDepth=ad;
    p.colorScheme=cs; p.alphaScheme=ad==0?0:as;
    p.colorFormat=model==VADG_MODEL_INDEXED?VADG_CF_RGB8:0;
    p.alphaFormat=model==VADG_MODEL_INDEXED?VADG_AF_U8:0;
    p.colorFilter=cf; p.alphaFilter=af;
    VadgBuffer out{}; VadgStatusInfo st{};
    int rc=api.encode(&p,&out,&st);
    if(rc!=VADG_OK){ r.err=st.message[0]?st.message:"encode failed"; return r; }
    r.bytes=(long)out.size;
    if(api.decode){ VadgImage img{}; VadgStatusInfo ds{}; r.ok=(api.decode(out.data,out.size,&img,&ds)==VADG_OK); api.imgFree(&img); }
    api.bufFree(&out);
    return r;
}

struct WinInfo { uint32_t w,h; uint8_t cd,ad; int mode; const char* layer; };
static void analyze(const std::vector<std::pair<uint8_t,long>>& best,
                    const WinInfo& wi, int& s3Wins,int& s3StrictWins,int& total){
    if(best.empty()) return;
    total++;
    auto it=std::find_if(best.begin(),best.end(),[](const std::pair<uint8_t,long>&p){return p.first==3;});
    if(it==best.end()) return;
    long s3b=it->second;
    long m=std::min_element(best.begin(),best.end(),
             [](const std::pair<uint8_t,long>&a,const std::pair<uint8_t,long>&b){return a.second<b.second;})->second;
    bool co = (s3b==m);
    int nTie=0; for(auto&p:best) if(p.second==m) nTie++;
    bool strict = co && nTie==1;
    if(co) s3Wins++;
    if(strict) s3StrictWins++;
    if(co){
        std::printf("S3 %s co-min %s %ux%u cd=%u ad=%u mode=%s S3=%ld",
                    strict?"STRICT":"tie   ",wi.layer,wi.w,wi.h,wi.cd,wi.ad,kModeName[wi.mode],s3b);
        std::printf(" | ");
        for(auto&p:best) std::printf("S%d=%ld ",p.first,p.second);
        std::printf("\n");
    }
}

int main(int argc,char** argv){
    const char* dll=argc>1?argv[1]:"./vadg.dll";
    const char* csvp=argc>2?argv[2]:"bench_s3_eval.csv";
    if(!api.load(dll)) return 1;
    FILE* csv=std::fopen(csvp,"w");
    std::fprintf(csv,"layer,content,size,cdepth,adepth,filter,scheme,bytes,decodeOk,error\n");

    const uint32_t sizes[][2]={{8,8},{12,12},{16,16},{24,24},{32,32},{48,48},{64,64},{96,96}};
    const uint8_t idxColorSchemes[]={0,1,3,4,5};
    const uint8_t idxAlphaSchemes[]={0,1,3,4,8};
    const uint8_t filters[]={0,1,2,3,4};
    int s3Wins=0, s3StrictWins=0, total=0;

    const uint8_t pal[16][3]={
        {0,0,0},{255,0,0},{0,255,0},{0,0,255},{255,255,0},{255,0,255},{0,255,255},{255,255,255},
        {128,0,0},{0,128,0},{0,0,128},{128,128,0},{128,0,128},{0,128,128},{64,64,64},{192,192,192}};

    for(int mode=0; mode<8; ++mode)
      for(auto& sz:sizes)
        for(uint8_t depth:{(uint8_t)1,(uint8_t)2,(uint8_t)4}){
            int N=1<<depth;
            // ---- INDEXED color layer ----
            {
                std::vector<uint8_t> px(size_t(sz[0])*sz[1]*4);
                std::mt19937 rng(0x1234u+mode*97+depth);
                for(uint32_t y=0;y<sz[1];++y) for(uint32_t x=0;x<sz[0];++x){
                    int idx=pickIdx(mode,x,y,sz[0],rng,N);
                    uint8_t* p=&px[(size_t(y)*sz[0]+x)*4];
                    p[0]=pal[idx&15][0];p[1]=pal[idx&15][1];p[2]=pal[idx&15][2];p[3]=255;
                }
                std::vector<std::pair<uint8_t,long>> best;
                for(uint8_t s:idxColorSchemes){
                    long bmin=LongMax();
                    for(uint8_t f:filters){
                        Res r=measure(px,sz[0],sz[1],VADG_MODEL_INDEXED,depth,0,s,0,f,0);
                        std::fprintf(csv,"INDEXED_color,%s,%ux%u,%u,0,%u,S%d,%ld,%d,%s\n",
                                     kModeName[mode],sz[0],sz[1],depth,f,s,r.bytes,r.ok?1:0,r.err.c_str());
                        if(r.ok&&r.bytes>=0) bmin=std::min(bmin,(long)r.bytes);
                    }
                    if(bmin!=LongMax()) best.push_back({s,bmin});
                }
                WinInfo wi{sz[0],sz[1],depth,0,mode,"INDEXED_color"};
                analyze(best,wi,s3Wins,s3StrictWins,total);
            }
            // ---- INDEXED alpha layer ----
            {
                std::vector<uint8_t> px2(size_t(sz[0])*sz[1]*4);
                std::mt19937 rng2(0x55aa+mode*31+depth);
                for(uint32_t y=0;y<sz[1];++y) for(uint32_t x=0;x<sz[0];++x){
                    int idx=pickIdx(mode,x,y,sz[0],rng2,N);
                    uint8_t* p=&px2[(size_t(y)*sz[0]+x)*4];
                    p[0]=40;p[1]=40;p[2]=40;p[3]=uint8_t(idx*255/(N-1?N-1:1));
                }
                std::vector<std::pair<uint8_t,long>> best;
                for(uint8_t s:idxAlphaSchemes){
                    long bmin=LongMax();
                    for(uint8_t f:filters){
                        Res r=measure(px2,sz[0],sz[1],VADG_MODEL_INDEXED,8,depth,0,s,0,f);
                        std::fprintf(csv,"INDEXED_alpha,%s,%ux%u,8,%u,%u,S%d,%ld,%d,%s\n",
                                     kModeName[mode],sz[0],sz[1],depth,f,s,r.bytes,r.ok?1:0,r.err.c_str());
                        if(r.ok&&r.bytes>=0) bmin=std::min(bmin,(long)r.bytes);
                    }
                    if(bmin!=LongMax()) best.push_back({s,bmin});
                }
                WinInfo wi{sz[0],sz[1],8,depth,mode,"INDEXED_alpha"};
                analyze(best,wi,s3Wins,s3StrictWins,total);
            }
        }
    std::fclose(csv);
    api.unload();
    std::printf("\n=== S3 EVAL SUMMARY ===\n");
    std::printf("total scenarios: %d\n",total);
    std::printf("S3 co-minimum (tie allowed): %d\n",s3Wins);
    std::printf("S3 STRICT unique minimum: %d\n",s3StrictWins);
    return 0;
}
