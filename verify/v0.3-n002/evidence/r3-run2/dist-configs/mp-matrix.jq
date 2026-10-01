def cnt($ch; $fld; $ip): [.nftables[]? | select(.rule?) | .rule | select((.comment // "") | startswith("ecf:deny:budget")) | select(.chain==$ch) | select(any(.expr[]?.match?; .left.payload.field==$fld and .right==$ip))] | length;
(cnt("output"; "daddr"; $a)|tostring)+","+(cnt("input"; "saddr"; $a)|tostring)+","+(cnt("output"; "daddr"; $b)|tostring)+","+(cnt("input"; "saddr"; $b)|tostring)
