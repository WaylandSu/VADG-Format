cmake_minimum_required(VERSION 3.16)
project(vadg_codec VERSION 1.0.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

set(VADG_SOURCES
    src/vadg_common.cpp
    src/vadg_algorithms.cpp
    src/vadg_codec.cpp
)

option(VADG_DECODE_ONLY "Build a decode-only library (encode API omitted)" OFF)
option(VADG_SIZE_OPT "Optimize for small binaries (no exceptions/RTTI, section GC)" ON)
option(VADG_ENABLE_AUTO "Include encodeVadgAuto (scheme search)" ON)
option(VADG_ENABLE_JOINT "Include the joint RGBA palette encoder path" ON)
option(VADG_ENABLE_FILTERS "Include scanline filters 1-4 (filter 0 is always supported)" ON)

# The codec is written in C-style C++: it uses its own Vec backed by malloc/free
# and never throws or uses RTTI.  Size optimization therefore removes roughly
# 70% of the DLL with no behaviour change.  It is ON by default so every build
# (including release workflows) produces the compact artifacts.
if(VADG_SIZE_OPT)
    set(VADG_SIZE_FLAGS -Os -ffunction-sections -fdata-sections)
    if(MSVC)
        list(APPEND VADG_SIZE_FLAGS /Os /GF /Gy)
    else()
        list(APPEND VADG_SIZE_FLAGS -fno-exceptions -fno-rtti)
    endif()
endif()

function(vadg_apply_feature_flags target)
    target_compile_definitions(${target} PRIVATE
        VADG_ENABLE_AUTO=$<BOOL:${VADG_ENABLE_AUTO}>
        VADG_ENABLE_JOINT=$<BOOL:${VADG_ENABLE_JOINT}>
        VADG_ENABLE_FILTERS=$<BOOL:${VADG_ENABLE_FILTERS}>
    )
endfunction()

function(vadg_apply_size_opts target)
    if(NOT VADG_SIZE_OPT)
        return()
    endif()
    target_compile_options(${target} PRIVATE ${VADG_SIZE_FLAGS})
    if(MSVC)
        target_link_options(${target} PRIVATE /OPT:REF /OPT:ICF)
    else()
        target_link_options(${target} PRIVATE -Wl,--gc-sections)
    endif()
    if(CMAKE_BUILD_TYPE STREQUAL "Release" AND NOT MSVC)
        target_link_options(${target} PRIVATE -s)
    endif()
endfunction()

add_library(vadg SHARED ${VADG_SOURCES})
target_include_directories(vadg PUBLIC ${CMAKE_CURRENT_SOURCE_DIR}/include)
set_target_properties(vadg PROPERTIES OUTPUT_NAME vadg)
if(MSVC)
    set_target_properties(vadg PROPERTIES WINDOWS_EXPORT_ALL_SYMBOLS ON)
endif()
if(VADG_DECODE_ONLY)
    target_compile_definitions(vadg PUBLIC VADG_DECODE_ONLY)
    set_target_properties(vadg PROPERTIES OUTPUT_NAME vadg_decode)
endif()
vadg_apply_feature_flags(vadg)
vadg_apply_size_opts(vadg)

# Static variant. Uses a distinct output name so it never collides with the
# import library generated for the shared variant on Windows.
add_library(vadg_static STATIC ${VADG_SOURCES})
target_include_directories(vadg_static PUBLIC ${CMAKE_CURRENT_SOURCE_DIR}/include)
target_compile_definitions(vadg_static PUBLIC VADG_STATIC)
set_target_properties(vadg_static PROPERTIES OUTPUT_NAME vadg_static)
vadg_apply_feature_flags(vadg_static)
vadg_apply_size_opts(vadg_static)
if(VADG_DECODE_ONLY)
    target_compile_definitions(vadg_static PUBLIC VADG_DECODE_ONLY)
    set_target_properties(vadg_static PROPERTIES OUTPUT_NAME vadg_decode_static)
endif()

# Self-contained test binary: links the same sources statically so no import
# library / DLL search path is needed when running ctest. It always builds the
# full codec so encode/decode round-trips are still exercised.
add_executable(vadg_test test/vadg_test.cpp ${VADG_SOURCES})
target_compile_definitions(vadg_test PRIVATE VADG_STATIC)
target_include_directories(vadg_test PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/include)
vadg_apply_feature_flags(vadg_test)

enable_testing()
add_test(NAME vadg_roundtrip COMMAND vadg_test)
