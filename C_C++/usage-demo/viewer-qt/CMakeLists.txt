cmake_minimum_required(VERSION 3.16)
project(vadg_viewer_qt VERSION 1.0.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

# 同时支持 Qt 5.15+ 与 Qt 6。
find_package(QT NAMES Qt6 Qt5 REQUIRED COMPONENTS Widgets)
find_package(Qt${QT_VERSION_MAJOR} REQUIRED COMPONENTS Widgets)

# 直接静态链接参考编解码器源码，无需先生成 vadg.dll / libvadg.so。
set(VADG_CODEC_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../../codec-lib")
set(VADG_CODEC_SOURCES
    "${VADG_CODEC_DIR}/src/vadg_common.cpp"
    "${VADG_CODEC_DIR}/src/vadg_algorithms.cpp"
    "${VADG_CODEC_DIR}/src/vadg_codec.cpp"
)

add_executable(vadg_viewer_qt
    main.cpp
    ${VADG_CODEC_SOURCES}
)

target_compile_definitions(vadg_viewer_qt PRIVATE VADG_STATIC)
target_include_directories(vadg_viewer_qt PRIVATE "${VADG_CODEC_DIR}/include")
target_link_libraries(vadg_viewer_qt PRIVATE Qt${QT_VERSION_MAJOR}::Widgets)

set_target_properties(vadg_viewer_qt PROPERTIES
    OUTPUT_NAME vadg-viewer-qt
    AUTOMOC OFF
)
