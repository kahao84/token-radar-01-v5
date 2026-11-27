[![Token Radar](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01)
[![Rank](https://make.fun/badge/token-radar-01/kahao84/token-radar-01-v5/rank.svg)](https://make.fun/bounty/token-radar-01)
[![Reward](https://make.fun/badge/token-radar-01/kahao84/token-radar-01-v5/reward.svg)](https://make.fun/bounty/token-radar-01)

# Token Radar v5

A pre-token launch radar: it ranks 198 protocols whose token does not exist yet by implied value (launch value x token odds), and gives each one a farm plan with concrete steps, costs and time. The launch value comes from a log-log size curve fitted on 93 traded tokens, with each factor kept only after passing leave-one-out and walk-forward blind tests; token odds come from a Weibull survival model by pre-token age, adjusted for category, size and growth. Live tokens are shown separately at market cap, never a model value.

Run it locally:

```
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <kit>/input/snapshot.json
```

Bounty: https://make.fun/bounty/token-radar-01

Optional: earn referral rewards, a second way to make money: https://make.fun/r/w794aver
