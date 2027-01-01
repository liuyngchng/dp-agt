# 数据共享 使用说明

跨任务数据交接：任务 A 把结论写入共享区，任务 B（无 session 关联）按相同 `ns` + `key` 取出。写入后在保留天数内有效，超期自动清理。

Agent 已掌握全部读写命令（见系统提示词「数据共享」章节），**提示词里只需一句话交代「写什么 / 读什么」**，不用写 curl。

## 写数据

在写入方接口（如 `demo/write-demo`）的提示词末尾加一句：

> 把本次处理结论写入数据共享：`ns` 用 `{{agent_store_ns}}`，`key` 用「示例结论」，`value` 为处理意见文本。

`{{agent_store_ns}}` 会自动替换成当前接口路径的点号形式（`demo.write-demo`）。

## 读数据

在读取方接口（如 `demo/read-demo`）的提示词开头加一句：

> 先读数据共享中 `ns=demo.write-demo`、`key=示例结论` 的内容；若 404（上游尚未写入或已过期），标记 `need_human: true`，`fail_reason` 注明「共享数据不存在」。

## 关键注意点

1. **`ns` 要对齐**：写入方用 `{{agent_store_ns}}`（= 自己的接口路径）；读取方写死对方的接口路径（`demo.write-demo`），不能用 `{{agent_store_ns}}`（会变成 `demo.read-demo`）。
2. **`{{agent_store_ns}}` 是提示词占位符**，渲染期由系统替换，不是 shell 变量。
3. **`value` 支持文本或 `JSON`**：纯文本直接写字符串；`JSON` 直接写对象/数组（Agent 自动识别）。单条不超过 `100KB`。

## 管理端

数据由 Agent 自动读写；管理员在「数据浏览」子 Tab 中查看与清理，通常无需手动增删。
