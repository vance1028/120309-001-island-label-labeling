# 离岛便民寄送的错标召回与双端预约

## 现场口径

reads 仅为射频目击，scope 区分封装台与候件区。bindings 表示封装时实物、纸签和电子签的合成绑定。orders 的 accepted 表示补寄约定已通知并获客户接受。handover 的 collected 与 returned 是海岛柜台实物事实；stock 可被用于替件的实物批号。at 是同一套合成分钟，文件数组为到达次序。 manifests 的 received 只表示收到版本，active 才是实启。ferries 为演练船期，exchanges 的 staged 已暂存给特定单，refunds 的 paid 已真实支付。

## 本地终端

使用 Node.js 24 及 npm，现场资料为合成数据。启动时输出本地端口 port。每个终端可使用单独的 JSON 资料文件。第二个参数可指定本机端口。

    node tools/local-site.mjs inputs.json
    npm test

GET /observations 按 stream 指定资料中顶层数组，cursor 为已读取条数，size 为页长（1 至 100）。响应包含原 records、下一游标 next 与 complete。游标仅反映传输位置，同一游标重复读取不会推进任何设备动作。

POST /receipt 接收含 id、payload 的 JSON，先把收到的对象输出到终端，再以 HTTP 202 回同 id 的 received。该回执仅证明字节已收到，真实现场与业务进度分别由各端资料给出。
