跨机器集群部署:

  1. 生成 token:       ./build/deploy.sh gen-token
  2. 控制面服务器:      ./build/deploy.sh up control
  3. 每台 runner 服务器: ./build/deploy.sh up runner

  多台服务器各跑一个 runner 时，都用默认端口 21001 即可；

 同一台机器上跑多个 runner 才需要区分端口（注意 runner 不会使用任何 ./data/cfg.yml 中的配置参数）例如:

```sh
RUNNER_PORT=21001 RUNNER_MAX_CONCURRENT=8 ./build/deploy.sh up runner   # 第一个
RUNNER_PORT=21002 RUNNER_MAX_CONCURRENT=8  ./build/deploy.sh up runner   # 第二个
```

​    

  详细说明见 ./build/deploy.sh --help
