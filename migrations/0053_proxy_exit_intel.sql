-- 为独立上游代理节点记录最近一次显式探测拿到的真实出口 IP 与多维度画像（地区、ASN、类型、纯净度与风险标志）。
ALTER TABLE upstream_proxies ADD COLUMN exit_ip TEXT;
ALTER TABLE upstream_proxies ADD COLUMN exit_meta TEXT;
